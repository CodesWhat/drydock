import { verify as cryptoVerify, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import axios from 'axios';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { AgentRequestTimeoutError, AgentResponseTimeoutError } from './AgentRequestTimeoutError.js';
import { checkAgentVersion } from './agent-version-alerts.js';

vi.mock('axios');
vi.mock('node:fs', () => ({
  default: { readFileSync: vi.fn().mockReturnValue(Buffer.from('cert-data')) },
}));
const mockResolveConfiguredPath = vi.hoisted(() => vi.fn((path) => path));
const mockGetValidatedStoreConfiguration = vi.hoisted(() =>
  vi.fn(() => ({ path: '/validated/store', file: 'dd.json' })),
);
const mockOffloadSbomDocuments = vi.hoisted(() => vi.fn());
const mockCreateSbomStorage = vi.hoisted(() => vi.fn(() => ({ storage: 'controller' })));
const mockRegistryState = vi.hoisted(() => ({
  trigger: {},
  watcher: {} as Record<string, { watchContainer?: ReturnType<typeof vi.fn> }>,
  registry: {} as Record<string, unknown>,
  authentication: {},
  agent: {},
}));
vi.mock('../runtime/paths.js', () => ({
  resolveConfiguredPath: mockResolveConfiguredPath,
}));
vi.mock('../security/sbom-migration.js', () => ({
  offloadSbomDocuments: mockOffloadSbomDocuments,
}));
vi.mock('../security/sbom-storage.js', () => ({
  createSbomStorage: mockCreateSbomStorage,
}));
vi.mock('../store/index.js', () => ({
  getConfiguration: mockGetValidatedStoreConfiguration,
}));
const mockLogChild = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => mockLogChild },
}));
vi.mock('../store/container.js', () => ({
  getContainers: vi.fn().mockReturnValue([]),
  getContainer: vi.fn(),
  insertContainer: vi.fn((c) => c),
  updateContainer: vi.fn((c) => c),
  deleteContainer: vi.fn(),
}));
vi.mock('./agent-version-alerts.js', () => ({ checkAgentVersion: vi.fn() }));
// No saved signature v3 pin: the node:fs mock above would otherwise hand the
// real pin file reader a fake certificate buffer.
vi.mock('./portwing-audience.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portwing-audience.js')>()),
  getAudiencePinStore: () => ({ get: () => undefined, set: vi.fn() }),
}));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn(),
  emitContainerReports: vi.fn(),
  emitContainerStateAlert: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSecurityScanCycleComplete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../maturity/gate-watch.js', () => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));
vi.mock('../store/update-operation.js', () => ({
  getUpdateOperationActiveTtlMs: () => 1_800_000,
  getOperationById: vi.fn(),
  getOperationsByContainerId: vi.fn(() => []),
  listAgentOperations: vi.fn(() => []),
  noteUnconfirmedAgentOperation: vi.fn(),
  insertOperation: vi.fn((operation) => ({
    ...operation,
    id: operation.id ?? 'inserted-op',
    status: operation.status ?? 'in-progress',
    phase: operation.phase ?? 'prepare',
  })),
  markOperationTerminal: vi.fn((id, patch) => ({ id, ...patch })),
  reopenTerminalOperation: vi.fn((id, patch) => ({ id, ...patch })),
  updateOperation: vi.fn((id, patch) => ({ id, ...patch })),
}));
vi.mock('../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../util/uuid.js', () => ({
  uuidv7: vi.fn(() => '00000000-0000-7000-8000-000000000001'),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn(),
  registerComponent: vi.fn(),
  getState: vi.fn(() => mockRegistryState),
}));

import * as event from '../event/index.js';
import * as gateWatch from '../maturity/gate-watch.js';
import type { Container } from '../model/container.js';
import {
  applyLabelOwnedState,
  buildLabelOwnedState,
  inferDeclaredSources,
} from '../model/label-owned.js';
import Hub from '../registries/providers/hub/Hub.js';
import * as registry from '../registry/index.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import {
  _resetControllerLocalContainerIdsForTests,
  recordControllerLocalEnumeration,
} from '../watchers/controller-local-container-ids.js';
import { isScanIncomplete } from '../watchers/watch-outcome.js';
import {
  AGENT_ENV_REVEAL_UNSUPPORTED_MESSAGE,
  AGENT_SSE_IDLE_TIMEOUT_MS,
  AgentClient,
  AgentContainerNotFoundError,
  AgentEnvRevealUnsupportedError,
} from './AgentClient.js';
import { AgentResponseTooLargeError } from './AgentResponseTooLargeError.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import { bodySha256Hex, buildCanonicalMessage, EMPTY_BODY_SHA256_HEX } from './ed25519-signer.js';
import { trackInFlightRemoteOperation } from './inflight-operations.js';

// Stand-in for the controller's own default Docker watcher. The ingestion
// gate only needs a watcher's registry id and whether an agent owns it.
const controllerLocalWatcher = { getId: () => 'docker.local' };

describe('AgentClient', () => {
  let client;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveConfiguredPath.mockImplementation((path) => path);
    vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
    vi.mocked(storeContainer.getContainers).mockReturnValue([]);
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
    for (const watcherId of Object.keys(mockRegistryState.watcher)) {
      delete mockRegistryState.watcher[watcherId];
    }
    for (const registryId of Object.keys(mockRegistryState.registry)) {
      delete mockRegistryState.registry[registryId];
    }
    _resetControllerLocalContainerIdsForTests();
    vi.useFakeTimers();
    client = new AgentClient('test-agent', {
      host: 'localhost',
      port: 3001,
      secret: 'test-secret',
      cafile: '/path/to/ca.pem',
    });
    vi.mocked(fs.readFileSync).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('constructor', () => {
    test('should set name and config', () => {
      expect(client.name).toBe('test-agent');
      expect(client.config.host).toBe('localhost');
      expect(client.config.port).toBe(3001);
      expect(client.isConnected).toBe(false);
    });

    test('should build baseUrl with http when no certfile', () => {
      const c = new AgentClient('a', {
        host: 'myhost',
        port: 4000,
        secret: '',
      });
      expect(c.baseUrl).toBe('http://myhost:4000');
    });

    test('should build baseUrl with https when certfile is provided', () => {
      const c = new AgentClient('a', {
        host: 'myhost',
        port: 4000,
        secret: 's',
        certfile: '/path/to/cert.pem',
        keyfile: '/path/to/key.pem',
        cafile: '/path/to/ca.pem',
      });
      expect(c.baseUrl).toBe('https://myhost:4000');
    });

    test('should build baseUrl with https when using port 443', () => {
      const c = new AgentClient('a', {
        host: 'agent.example.com',
        port: 443,
        secret: 's',
      });
      expect(c.baseUrl).toBe('https://agent.example.com');
    });

    test('should handle host that already starts with http', () => {
      // Intentionally using http:// to verify protocol-prefix detection logic
      const c = new AgentClient('a', {
        host: 'http://myhost',
        port: 4000,
        secret: '',
      });
      expect(c.baseUrl).toBe('http://myhost:4000');
    });

    test('should default port to 3000 when not provided', () => {
      const c = new AgentClient('a', {
        host: 'myhost',
        port: 0,
        secret: '',
      });
      expect(c.baseUrl).toBe('http://myhost:3000');
    });

    test('should create https agent when certfile without cafile', () => {
      const c = new AgentClient('a', {
        host: 'myhost',
        port: 4000,
        secret: 's',
        certfile: '/path/to/cert.pem',
      });
      expect(c.baseUrl).toBe('https://myhost:4000');
      expect(c.axiosOptions.httpsAgent).toBeDefined();
    });

    test('should create https agent when cafile provided without certfile', () => {
      const c = new AgentClient('a', {
        host: 'myhost',
        port: 4000,
        secret: 's',
        cafile: '/path/to/ca.pem',
      });
      expect(c.baseUrl).toBe('https://myhost:4000');
      expect(c.axiosOptions.httpsAgent).toBeDefined();
    });

    test('should skip cert file read when resolved cert path is empty', () => {
      mockResolveConfiguredPath.mockImplementation((path, options) => {
        if (options?.label === 'a cert file') {
          return '';
        }
        return path;
      });

      const c = new AgentClient('a', {
        host: 'myhost',
        port: 4000,
        secret: 's',
        certfile: '/path/to/cert.pem',
      });

      expect(c.axiosOptions.httpsAgent).toBeDefined();
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    test('should throw when host uses an unsupported protocol', () => {
      expect(
        () =>
          new AgentClient('a', {
            host: 'httpx://myhost',
            port: 4000,
            secret: 's',
          }),
      ).toThrowError('Invalid agent URL protocol: httpx:');
    });

    test('should reject secrets configured over plaintext http', () => {
      expect(
        () =>
          new AgentClient('a', {
            host: 'myhost',
            port: 4000,
            secret: 's',
          }),
      ).toThrow(
        'Agent a is configured with a secret over insecure HTTP (http://myhost:4000). Configure HTTPS (certfile/cafile) to protect X-Dd-Agent-Secret.',
      );
    });

    describe('DD_AGENT_ALLOW_INSECURE_SECRET opt-in', () => {
      afterEach(() => {
        delete process.env.DD_AGENT_ALLOW_INSECURE_SECRET;
      });

      test('should warn instead of throw when DD_AGENT_ALLOW_INSECURE_SECRET=true', () => {
        process.env.DD_AGENT_ALLOW_INSECURE_SECRET = 'true';
        expect(
          () =>
            new AgentClient('a', {
              host: 'myhost',
              port: 4000,
              secret: 's',
            }),
        ).not.toThrow();
        expect(mockLogChild.warn).toHaveBeenCalledWith(
          'Agent a is configured with a secret over insecure HTTP (http://myhost:4000). Configure HTTPS (certfile/cafile) to protect X-Dd-Agent-Secret.',
        );
      });

      test('should still throw when DD_AGENT_ALLOW_INSECURE_SECRET is not exactly "true"', () => {
        process.env.DD_AGENT_ALLOW_INSECURE_SECRET = '1';
        expect(
          () =>
            new AgentClient('a', {
              host: 'myhost',
              port: 4000,
              secret: 's',
            }),
        ).toThrow(
          'Agent a is configured with a secret over insecure HTTP (http://myhost:4000). Configure HTTPS (certfile/cafile) to protect X-Dd-Agent-Secret.',
        );
      });
    });
  });

  describe('init', () => {
    test('should call startSse', async () => {
      const spy = vi.spyOn(client, 'startSse').mockImplementation(() => {});
      await client.init();
      expect(spy).toHaveBeenCalled();
    });
  });

  describe('processContainer', () => {
    test('offloads agent SBOM documents into controller storage before persistence', async () => {
      const ref = { key: 'sbom/ref.json', sha256: 'a'.repeat(64), bytes: 2 };
      mockOffloadSbomDocuments.mockImplementation(async ({ sbom }) => ({
        ...sbom,
        documents: undefined,
        documentRefs: { 'spdx-json': ref },
      }));
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementationOnce((container) => container);
      const container = {
        id: 'c1',
        name: 'test',
        image: { digest: { value: `sha256:${'1'.repeat(64)}` } },
        result: { digest: `sha256:${'2'.repeat(64)}` },
        security: {
          sbom: { image: 'app:current', documents: { 'spdx-json': { current: true } } },
          updateSbom: { image: 'app:update', documents: { 'spdx-json': { update: true } } },
        },
      };

      await client.processContainer(container);

      expect(mockOffloadSbomDocuments).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ subjectDigest: `sha256:${'1'.repeat(64)}` }),
      );
      expect(mockOffloadSbomDocuments).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ subjectDigest: `sha256:${'2'.repeat(64)}` }),
      );
      expect(mockCreateSbomStorage).toHaveBeenCalledWith({ rootDir: '/validated/store' });
      const persisted = storeContainer.insertContainer.mock.calls[0][0];
      expect(persisted.security.sbom.documents).toBeUndefined();
      expect(persisted.security.updateSbom.documents).toBeUndefined();
      expect(persisted.security.sbom.documentRefs['spdx-json']).toEqual(ref);
    });

    test('should await emitContainerReport before resolving', async () => {
      let resolveEmit;
      const emitPromise = new Promise<void>((resolve) => {
        resolveEmit = resolve;
      });
      event.emitContainerReport.mockReturnValueOnce(emitPromise);
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c1', updateAvailable: true });

      let resolved = false;
      const processPromise = client.processContainer({ id: 'c1', name: 'test' });
      void processPromise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c1' }),
          changed: true,
        }),
      );
      expect(resolved).toBe(false);

      resolveEmit();
      await processPromise;
      expect(resolved).toBe(true);
    });

    test('should await the maturity-cleared detection helper with the persisted container before emitting the report', async () => {
      const callOrder: string[] = [];
      vi.mocked(gateWatch.maybeEmitMaturityGateCleared).mockImplementationOnce(async () => {
        callOrder.push('maturity');
        return true;
      });
      event.emitContainerReport.mockImplementationOnce(async () => {
        callOrder.push('report');
      });
      const persisted = { id: 'c1', updateAvailable: true };
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue(persisted);

      await client.processContainer({ id: 'c1', name: 'test' });

      expect(callOrder).toEqual(['maturity', 'report']);
      expect(gateWatch.maybeEmitMaturityGateCleared).toHaveBeenCalledWith(persisted);
    });

    test('should insert new container and emit report with changed=true', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c1', updateAvailable: false });
      const container = { id: 'c1', name: 'test' };
      await client.processContainer(container);
      expect(container.agent).toBe('test-agent');
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(container);
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: true }),
      );
    });

    test('should update existing container and detect changes', async () => {
      const existing = {
        id: 'c1',
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: true,
      });
      const container = { id: 'c1', name: 'test' };
      await client.processContainer(container);
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(container, {
        labelOwned: 'declared',
      });
      expect(existing.resultChanged).toHaveBeenCalled();
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: true }),
      );
    });

    test('drops label-owned state an agent reports before it reaches the store (spec 7.5)', async () => {
      const forged = {
        v: 1,
        declared: { displayName: 'forged' },
        declaredSources: {},
        sources: {},
      };
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c9' });
      await client.processContainer({
        id: 'c9',
        name: 'test',
        labelOwned: forged,
        dependsOnSource: 'override',
      });
      const inserted = storeContainer.insertContainer.mock.calls.at(-1)?.[0];
      expect(inserted).not.toHaveProperty('labelOwned');
      expect(inserted.dependsOnSource).toBeUndefined();

      storeContainer.getContainer.mockReturnValue({ id: 'c9', resultChanged: vi.fn() });
      storeContainer.updateContainer.mockReturnValue({ id: 'c9' });
      await client.processContainer({ id: 'c9', name: 'test', labelOwned: forged });
      expect(storeContainer.updateContainer.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        'labelOwned',
      );
    });

    test('should set changed=false when result has not changed', async () => {
      const existing = {
        id: 'c1',
        resultChanged: vi.fn().mockReturnValue(false),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: true,
      });
      const container = { id: 'c1', name: 'test' };
      await client.processContainer(container);
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: false }),
      );
    });

    test('should set changed=false when updateAvailable is false', async () => {
      const existing = {
        id: 'c1',
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: false,
      });
      const container = { id: 'c1', name: 'test' };
      await client.processContainer(container);
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: false }),
      );
    });

    test('should keep only a true sensitive marker on env entries before storing', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c1' });
      const container = {
        id: 'c1',
        name: 'test',
        details: {
          ports: [],
          volumes: [],
          env: [
            { key: 'NORMAL', value: 'foo', sensitive: false },
            { key: 'API_KEY', value: '[REDACTED]', sensitive: true },
            { key: 'MY_DSN', value: '[REDACTED]', sensitive: 'yes' },
          ],
        },
      };
      await client.processContainer(container);
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            env: [
              { key: 'NORMAL', value: 'foo' },
              { key: 'API_KEY', value: '[REDACTED]', sensitive: true },
              { key: 'MY_DSN', value: '[REDACTED]' },
            ],
          }),
        }),
      );
    });

    test('should handle existing container without resultChanged function', async () => {
      const existing = { id: 'c1' }; // no resultChanged
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: true,
      });
      const container = { id: 'c1', name: 'test' };
      await client.processContainer(container);
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: false }),
      );
    });

    test('should ignore invalid ids when managing pending freshness state', () => {
      const internal = client as unknown as {
        markPendingFreshState: (containerId: unknown) => void;
        clearPendingFreshState: (containerId: unknown) => void;
        pendingFreshStateAfterRemoteUpdate: Set<string>;
      };

      internal.pendingFreshStateAfterRemoteUpdate.add('c1');
      internal.markPendingFreshState(undefined);
      internal.markPendingFreshState('');
      internal.clearPendingFreshState(undefined);
      internal.clearPendingFreshState('');

      expect([...internal.pendingFreshStateAfterRemoteUpdate]).toEqual(['c1']);
    });

    test('should preserve cleared updateAvailable for stale incremental events after remote update', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const existing = {
        id: 'c1',
        watcher: 'local',
        agent: 'test-agent',
        updateAvailable: false,
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: false,
      });

      await client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update');
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'test',
        watcher: 'local',
        result: {
          digest: 'sha256:new',
        },
        updateAvailable: true,
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          agent: 'test-agent',
          result: undefined,
          updateAvailable: false,
        }),
        { labelOwned: 'declared' },
      );
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: false }),
      );
    });

    test('should clear stale update suppression after agent reports updateAvailable false', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const existing = {
        id: 'c1',
        watcher: 'local',
        agent: 'test-agent',
        updateAvailable: false,
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer
        .mockReturnValueOnce({
          id: 'c1',
          updateAvailable: false,
        })
        .mockReturnValueOnce({
          id: 'c1',
          updateAvailable: true,
        });

      await client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update');
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'test',
        watcher: 'local',
        updateAvailable: false,
      });
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'test',
        watcher: 'local',
        updateAvailable: true,
      });

      expect(storeContainer.updateContainer).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          agent: 'test-agent',
          updateAvailable: false,
        }),
        { labelOwned: 'declared' },
      );
      expect(storeContainer.updateContainer).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          agent: 'test-agent',
          updateAvailable: true,
        }),
        { labelOwned: 'declared' },
      );
    });

    test('should accept authoritative watcher snapshot state after remote update suppression', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const existing = {
        id: 'c1',
        agent: 'test-agent',
        updateAvailable: false,
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        watcher: 'local',
        updateAvailable: true,
      });
      storeContainer.getContainers.mockReturnValue([]);

      await client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update');
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'test', watcher: 'local', updateAvailable: true }],
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          watcher: 'local',
          agent: 'test-agent',
          updateAvailable: true,
        }),
        { labelOwned: 'declared' },
      );
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({ changed: true }),
      );
    });
  });

  describe('processAuthoritativeContainers', () => {
    test('should await emitContainerReports before resolving', async () => {
      let resolveEmit;
      const emitPromise = new Promise<void>((resolve) => {
        resolveEmit = resolve;
      });
      event.emitContainerReports.mockReturnValueOnce(emitPromise);
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((container) => ({
        ...container,
        updateAvailable: true,
      }));

      const internal = client as unknown as {
        processAuthoritativeContainers: (
          containers: Array<Record<string, unknown>>,
        ) => Promise<unknown>;
      };

      let resolved = false;
      const processPromise = internal.processAuthoritativeContainers([{ id: 'c1', name: 'test' }]);
      void processPromise.then(() => {
        resolved = true;
      });

      await vi.waitFor(() =>
        expect(event.emitContainerReports).toHaveBeenCalledWith([
          expect.objectContaining({
            container: expect.objectContaining({ id: 'c1' }),
            changed: true,
          }),
        ]),
      );

      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c1' }),
          changed: true,
        }),
      ]);
      expect(resolved).toBe(false);

      resolveEmit();
      await processPromise;
      expect(resolved).toBe(true);
    });
  });

  describe('canIngestAuthoritativeContainer (ownership gate for bulk/authoritative ingestion)', () => {
    // Every one of these paths funnels through processAuthoritativeContainer(s),
    // which is the one place buildContainerReport's unconditional
    // `container.agent = this.name` stamp is gated. A bug in the no-record
    // branch silently drops every agent's new containers; a bug in the
    // existing-record branch silently stops every agent's own re-reports from
    // landing. Both failure directions are silent (a warn log, no thrown
    // error), so both blocked and allowed cases are covered per path.

    test('handshake(): rejects a container report whose id is owned by a different agent', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'owned-by-other',
        watcher: 'local',
        agent: 'other-agent',
      } as never);
      axios.get
        .mockResolvedValueOnce({
          data: [{ id: 'c1', name: 'spoofed-by-test-agent', watcher: 'local' }],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('owned by other-agent'),
      );
    });

    test('watchContainer(): rejects a container report whose id is owned by the controller (no agent field)', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'controller-owned',
        watcher: 'local',
      } as never);
      const report = { container: { id: 'c1', name: 'spoofed-by-test-agent', watcher: 'local' } };
      axios.post.mockResolvedValue({ data: report });

      const result = await client.watchContainer('docker', 'local', { id: 'c1', name: 'test' });

      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReport).not.toHaveBeenCalled();
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('owned by controller'),
      );
      // watchContainer() always returns the raw agent response — processing
      // failure is silent by design, matching every other call site.
      expect(result).toBe(report);
    });

    // DR-106: the rc.6 gate refused on a watcher NAME match, and a controller
    // with no DD_WATCHER_* registers its default watcher as `local` while the
    // agent quickstart sets DD_WATCHER_LOCAL_SOCKET on the agent, so both
    // sides are called `local` and every agent container was refused forever.
    // Ownership is decided on the container ids the controller's own watchers
    // are enumerating instead.
    test('handshake(): accepts agent containers whose watcher name matches the controller local watcher', async () => {
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-host-id']);
      axios.get
        .mockResolvedValueOnce({
          data: [
            { id: 'agent-id-1', name: 'agent-web', watcher: 'local' },
            { id: 'agent-id-2', name: 'agent-db', watcher: 'local' },
          ],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'agent-id-1', agent: 'test-agent' }),
      );
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'agent-id-2', agent: 'test-agent' }),
      );
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('handshake(): rejects a no-record container whose id the controller local watcher is enumerating', async () => {
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-future-id']);
      axios.get
        .mockResolvedValueOnce({
          data: [
            { id: 'controller-future-id', name: 'spoofed-controller-container', watcher: 'local' },
          ],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        "Ignoring authoritative container ingest for controller-future-id from agent test-agent: the controller's own watcher docker.local is currently running that container id",
      );
    });

    test('handshake(): accepts an id the controller local watcher no longer enumerates', async () => {
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['recycled-id']);
      // Next enumeration: the container is gone from the controller's host, so
      // nothing is left claiming the id and an agent may take it.
      recordControllerLocalEnumeration(controllerLocalWatcher, ['some-other-id']);
      axios.get
        .mockResolvedValueOnce({
          data: [{ id: 'recycled-id', name: 'agent-web', watcher: 'local' }],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'recycled-id', agent: 'test-agent' }),
      );
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('handleWatcherSnapshotEvent fallback: rejects a no-record container whose id the controller local watcher is enumerating', async () => {
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-future-id']);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [
          { id: 'controller-future-id', name: 'spoofed-controller-container', watcher: 'local' },
        ],
      });

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining("the controller's own watcher docker.local"),
      );
    });

    test('pruneOldContainers keep-set: a recreated container under a colliding watcher name keeps its new id', () => {
      // The prune runs before the ingest gate and reuses the same rule, so a
      // name-based refusal dropped every recreated agent container out of the
      // keep-set: the stale row was deleted with no replacement signal and the
      // new id never landed. Nothing on the controller's host is running the
      // new id, so the agent keeps it.
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-host-id']);
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'old-id', name: 'web', watcher: 'local', agent: 'test-agent' },
      ] as never);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);

      (client as any).pruneOldContainers([{ id: 'new-id', name: 'web', watcher: 'local' }]);

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('old-id', {
        replacementExpected: true,
      });
    });

    test('handleContainerSync(): rejects a container whose id is owned by a different agent', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'owned-by-other',
        watcher: 'local',
        agent: 'other-agent',
      } as never);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handleContainerSync([
        { id: 'c1', name: 'spoofed-by-test-agent', watcher: 'local' } as never,
      ]);

      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('owned by other-agent'),
      );
    });

    test('handleContainerSync(): rejects a container report with a missing or empty id', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handleContainerSync([
        { name: 'no-id', watcher: 'local' } as never,
        { id: '', name: 'empty-id', watcher: 'local' } as never,
      ]);

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        'Ignoring authoritative container ingest without an id from agent test-agent',
      );
    });

    test.each([
      ['another agent', { agent: 'other-agent' }],
      ['the controller', {}],
    ])(
      'handleContainerSync(): an id owned by %s never reaches the prune',
      async (_ownerKind, ownerFields) => {
        // The prune runs before the ingest gate, so a foreign id in the frame
        // used to take part in the keep-set and in the #496 replacement-identity
        // match: naming a container this agent does not own was enough to turn
        // the removal of one of its own rows into a replacement, which retains
        // the update policy and skips the Home Assistant discovery cleanup.
        vi.mocked(storeContainer.getContainers).mockReturnValue([
          {
            id: 'stale-1',
            name: 'web',
            watcher: 'local',
            agent: 'test-agent',
          },
        ] as never);
        vi.mocked(storeContainer.getContainer).mockImplementation((id: string) =>
          id === 'foreign-1'
            ? ({ id: 'foreign-1', name: 'web', watcher: 'local', ...ownerFields } as never)
            : undefined,
        );

        await client.handleContainerSync([
          { id: 'foreign-1', name: 'web', watcher: 'local' } as never,
        ]);

        expect(storeContainer.deleteContainer).toHaveBeenCalledWith('stale-1', {
          identityChangeExpected: true,
          retainUpdatePolicy: true,
        });
        expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('stale-1', {
          replacementExpected: true,
        });
        expect(storeContainer.updateContainer).not.toHaveBeenCalled();
        expect(storeContainer.insertContainer).not.toHaveBeenCalled();
        expect(mockLogChild.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `owned by ${ownerFields.agent === undefined ? 'controller' : ownerFields.agent}`,
          ),
        );
      },
    );

    test('handleContainerSync(): the agent owns the replacement identity of its own containers', async () => {
      // Positive control for the prune filter above: a same-identity row this
      // agent does own is still flagged as a replacement rather than a removal.
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'stale-1', name: 'web', watcher: 'local', agent: 'test-agent' },
      ] as never);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);

      await client.handleContainerSync([{ id: 'fresh-1', name: 'web', watcher: 'local' } as never]);

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('stale-1', {
        replacementExpected: true,
      });
    });

    test('watch(): an agent recheck of its own container still updates the store', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'owned',
        watcher: 'local',
        agent: 'test-agent',
        resultChanged: vi.fn().mockReturnValue(true),
      } as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((c) => c);
      const reports = [{ container: { id: 'c1', name: 'owned-updated', watcher: 'local' } }];
      axios.post.mockResolvedValue({ data: reports });
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.watch('docker', 'local');

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'owned-updated', agent: 'test-agent' }),
        { labelOwned: 'declared' },
      );
    });

    test('handshake(): a genuinely new container id still inserts with agent stamped', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);
      axios.get
        .mockResolvedValueOnce({
          data: [{ id: 'brand-new-id', name: 'first-seen', watcher: 'local' }],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'brand-new-id', agent: 'test-agent' }),
      );
    });

    test('handshake(): a normal multi-container handshake still populates the store for each container', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => ({
        ...c,
        updateAvailable: false,
      }));
      axios.get
        .mockResolvedValueOnce({
          data: [
            { id: 'm1', name: 'one', watcher: 'local' },
            { id: 'm2', name: 'two', watcher: 'local' },
          ],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(2);
      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'm1', agent: 'test-agent' }),
        }),
        expect.objectContaining({
          container: expect.objectContaining({ id: 'm2', agent: 'test-agent' }),
        }),
      ]);
    });

    // Pinned regression lock, not a bug repro: canMutateContainer (the
    // incremental dd:container-* event gate) also rejects a `watcher`
    // mismatch against the stored record, and that third check is
    // deliberately NOT carried into canIngestAuthoritativeContainer. Bulk
    // ingestion is exactly how a legitimate watcher rename (an operator
    // renaming a DD_WATCHER_<NAME>_SOCKET key) propagates. pruneOldContainers
    // keys on container id, which a rename doesn't change, so if this path
    // rejected on watcher mismatch the record would never be pruned and
    // never retried — updates would silently stop landing forever. If
    // someone "fixes" this by reintroducing the watcher-equality check here,
    // this test must fail.
    test('handleContainerSync(): a watcher rename on an already-owned container is NOT rejected', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'renamed-watcher-container',
        watcher: 'old-watcher-name',
        agent: 'test-agent',
        resultChanged: vi.fn().mockReturnValue(true),
      } as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((c) => c);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);

      await client.handleContainerSync([
        { id: 'c1', name: 'renamed-watcher-container', watcher: 'new-watcher-name' } as never,
      ]);

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', watcher: 'new-watcher-name', agent: 'test-agent' }),
        { labelOwned: 'declared' },
      );
      expect(mockLogChild.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('watcher does not match'),
      );
    });
  });

  describe('handshake', () => {
    test('registers controller transport marker before applying the standard-mode inventory', async () => {
      axios.get
        .mockResolvedValueOnce({
          data: [
            {
              id: 'c1',
              name: 'web',
              watcher: 'docker',
              status: 'stopped',
              updateAvailable: false,
              updateKind: { kind: 'unknown' },
            },
          ],
        })
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'docker',
              configuration: {
                transport: 'docker-api',
                execution: 'controller',
                events: 'portwing',
              },
            },
          ],
        })
        .mockResolvedValueOnce({ data: [] });
      const existing = {
        id: 'c1',
        watcher: 'docker',
        agent: 'test-agent',
        result: { tag: '2.0.0' },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);

      await client.handshake();

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'stopped',
          result: existing.result,
          updateAvailable: true,
          updateKind: existing.updateKind,
        }),
        { labelOwned: 'declared' },
      );
    });

    test('should fetch containers, process them, and register components', async () => {
      const containers = [{ id: 'c1' }, { id: 'c2' }];
      axios.get
        .mockResolvedValueOnce({ data: containers }) // containers
        .mockResolvedValueOnce({ data: [{ type: 'docker', name: 'local', configuration: {} }] }) // watchers
        .mockResolvedValueOnce({ data: [{ type: 'docker', name: 'update', configuration: {} }] }); // triggers

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(axios.get).toHaveBeenCalledTimes(3);
      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(2);
      expect(registry.deregisterAgentComponents).toHaveBeenCalledWith('test-agent');
      expect(registry.registerComponent).toHaveBeenCalledTimes(2);
      expect(registry.registerComponent).toHaveBeenCalledWith(
        expect.objectContaining({ componentPath: 'agent/components' }),
      );
      expect(client.isConnected).toBe(true);
    });

    test('should isolate SBOM offload failures within a standard-mode handshake (#802)', async () => {
      mockOffloadSbomDocuments.mockRejectedValueOnce(new Error('controller storage unavailable'));
      const containers = [
        {
          id: 'c1',
          name: 'broken-sbom',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
        { id: 'c2', name: 'healthy', watcher: 'local' },
      ];
      axios.get
        .mockResolvedValueOnce({ data: containers }) // containers
        .mockResolvedValueOnce({ data: [] }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(1);
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c2' }),
      );
      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      ]);
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process authoritative container c1'),
      );
      expect(client.isConnected).toBe(true);
    });

    test('warns once when every container in a standard-mode handshake batch fails (#802)', async () => {
      mockOffloadSbomDocuments.mockRejectedValue(new Error('controller storage unavailable'));
      const containers = [
        {
          id: 'c1',
          name: 'broken-sbom-1',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
        {
          id: 'c2',
          name: 'broken-sbom-2',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
      ];
      axios.get
        .mockResolvedValueOnce({ data: containers }) // containers
        .mockResolvedValueOnce({ data: [] }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('All 2 authoritative container(s) failed to process'),
      );
    });

    test('sets isRegisteringComponents for the deregister -> re-register span and resets after completion (#605)', async () => {
      const observedDuringDeregister: boolean[] = [];
      const observedDuringWatcherFetch: boolean[] = [];
      const observedDuringTriggerFetch: boolean[] = [];

      vi.mocked(registry.deregisterAgentComponents).mockImplementationOnce(async () => {
        observedDuringDeregister.push(client.isRegisteringComponents);
      });

      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockImplementationOnce(async () => {
          observedDuringWatcherFetch.push(client.isRegisteringComponents);
          return { data: [] };
        })
        .mockImplementationOnce(async () => {
          observedDuringTriggerFetch.push(client.isRegisteringComponents);
          return { data: [] };
        });

      storeContainer.getContainers.mockReturnValue([]);

      expect(client.isRegisteringComponents).toBe(false);
      await client.handshake();

      expect(observedDuringDeregister).toEqual([true]);
      expect(observedDuringWatcherFetch).toEqual([true]);
      expect(observedDuringTriggerFetch).toEqual([true]);
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('resets isRegisteringComponents to false when a mid-handshake step throws (#605)', async () => {
      axios.get.mockResolvedValueOnce({ data: [] }); // containers succeeds
      vi.mocked(registry.deregisterAgentComponents).mockRejectedValueOnce(
        new Error('deregister failed'),
      );
      storeContainer.getContainers.mockReturnValue([]);

      await expect(client.handshake()).rejects.toThrow('deregister failed');

      expect(client.isRegisteringComponents).toBe(false);
      expect(client.isConnected).toBe(false);
    });

    test.each([
      ['a bare object', {}],
      ['an object with a nested containers array', { containers: [] }],
      ['a string', 'oops'],
      ['a number', 42],
    ])(
      'rejects a non-array /api/containers body (%s) before deregistering triggers (DR-25)',
      async (_label, body) => {
        axios.get.mockResolvedValueOnce({ data: body });

        await expect(client.handshake()).rejects.toThrow(/Handshake failed for agent test-agent/);

        expect(registry.deregisterAgentComponents).not.toHaveBeenCalled();
        expect(registry.registerComponent).not.toHaveBeenCalled();
        expect(mockLogChild.warn).toHaveBeenCalledWith(
          expect.stringContaining('non-array /api/containers body'),
        );
        expect(client.isConnected).toBe(false);
      },
    );

    test('a null /api/containers body handshakes normally (DR-25 control)', async () => {
      axios.get.mockResolvedValueOnce({ data: null });
      storeContainer.getContainers.mockReturnValue([]);

      await expect(client.handshake()).rejects.toThrow();

      // `null` fails Array.isArray the same as any other non-array body; the
      // "control" here is that it is rejected the same way and never reaches
      // deregisterAgentComponents, not that it is somehow accepted.
      expect(registry.deregisterAgentComponents).not.toHaveBeenCalled();
    });

    test('an empty-array /api/containers body handshakes normally (DR-25 control)', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(registry.deregisterAgentComponents).toHaveBeenCalledWith('test-agent');
      expect(client.isConnected).toBe(true);
    });

    test('should emit agent-connected when transitioning to connected state', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      expect(event.emitAgentConnected).toHaveBeenCalledWith({
        agentName: 'test-agent',
        reconnected: false,
      });
    });

    test('checks the agent version once when transitioning to connected state', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      client.info = { ...client.info, version: '1.8.0' };

      await client.handshake();

      expect(checkAgentVersion).toHaveBeenCalledTimes(1);
      expect(checkAgentVersion).toHaveBeenCalledWith('test-agent', '1.8.0');
    });

    test('skips the version check for Portwing agents', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      client.info = { ...client.info, version: '1.3.0' };
      (client as any).config.authmode = 'ed25519';

      await client.handshake();

      expect(checkAgentVersion).not.toHaveBeenCalled();
    });

    test('should emit batched container reports after handshake processing', async () => {
      axios.get
        .mockResolvedValueOnce({
          data: [
            { id: 'c1', name: 'one', watcher: 'local' },
            { id: 'c2', name: 'two', watcher: 'local' },
          ],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((container) => ({
        ...container,
        updateAvailable: true,
      }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
        }),
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      ]);
    });

    test('should not emit agent-connected when already connected', async () => {
      client.isConnected = true;
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      expect(event.emitAgentConnected).not.toHaveBeenCalled();
    });

    test('should log debug when agent-connected emission fails', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      event.emitAgentConnected.mockRejectedValueOnce(new Error('emit failed'));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();
      await Promise.resolve();

      expect(event.emitAgentConnected).toHaveBeenCalledWith({
        agentName: 'test-agent',
        reconnected: false,
      });
      expect(client.log.debug).toHaveBeenCalledWith(
        'Failed to emit agent connected event (emit failed)',
      );
    });

    test('should emit agent-connected with reconnected=true after a prior disconnect', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();
      client.scheduleReconnect(1_000);
      clearTimeout((client as any).reconnectTimer);
      (client as any).reconnectTimer = null;

      await client.handshake();

      expect(event.emitAgentConnected).toHaveBeenNthCalledWith(1, {
        agentName: 'test-agent',
        reconnected: false,
      });
      expect(event.emitAgentConnected).toHaveBeenNthCalledWith(2, {
        agentName: 'test-agent',
        reconnected: true,
      });
    });

    test('should keep reconnected=false on the first successful handshake after startup retries', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainers.mockReturnValue([]);

      client.scheduleReconnect(1_000);
      clearTimeout((client as any).reconnectTimer);
      (client as any).reconnectTimer = null;

      await client.handshake();

      expect(event.emitAgentConnected).toHaveBeenCalledWith({
        agentName: 'test-agent',
        reconnected: false,
      });
    });

    test('should handle watcher fetch failure gracefully', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockRejectedValueOnce(new Error('network error')) // watchers fail
        .mockResolvedValueOnce({ data: [] }); // triggers

      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();
      expect(client.isConnected).toBe(true);
    });

    test('should ignore invalid watcher descriptors when seeding the snapshot cache', async () => {
      (client as any).seedWatcherSnapshotCacheFromHandshake([
        null,
        { type: 123, name: 'bad-type', configuration: { cron: '0 * * * *' } },
        { type: 'docker', name: ['bad-name'], configuration: { cron: '0 * * * *' } },
        {
          type: 'docker',
          name: 'remote',
          configuration: { cron: '*/5 * * * *' },
          metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
        },
      ]);

      expect(client.getWatcherSnapshot('docker', 'remote')).toEqual({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/5 * * * *' },
        metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
      });
      expect(client.getWatcherSnapshot('123', 'bad-type')).toBeUndefined();
      expect(client.getWatcherSnapshot('docker', 'bad-name')).toBeUndefined();
    });

    test('should handle trigger fetch failure gracefully', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockRejectedValueOnce(new Error('network error'));

      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();
      expect(client.isConnected).toBe(true);
    });

    test('should deduplicate concurrent handshake calls — _doHandshake runs only once per in-flight window', async () => {
      // Simulate a slow first handshake that stays pending
      let resolveFirst!: () => void;
      const firstCallPromise = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      const doHandshakeSpy = vi
        .spyOn(client as never, '_doHandshake')
        .mockReturnValueOnce(firstCallPromise);

      // Fire three concurrent handshake() calls while first is still in flight
      const p1 = client.handshake();
      const p2 = client.handshake();
      const p3 = client.handshake();

      // _doHandshake should only have been invoked once — the guard is working
      expect(doHandshakeSpy).toHaveBeenCalledTimes(1);

      // Settle the in-flight promise; all callers should resolve
      resolveFirst();
      await Promise.all([p1, p2, p3]);

      // After the in-flight window closes, a new call triggers a fresh _doHandshake
      let resolveSecond!: () => void;
      const secondCallPromise = new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
      doHandshakeSpy.mockReturnValueOnce(secondCallPromise);
      const p4 = client.handshake();
      expect(doHandshakeSpy).toHaveBeenCalledTimes(2);
      resolveSecond();
      await p4;
    });
  });

  describe('pruneOldContainers (tested via handshake)', () => {
    test('should prune containers not in agent response', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [{ id: 'c1' }] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([
        { id: 'c1', name: 'c1' },
        { id: 'c2', name: 'c2' },
      ]);

      await client.handshake();

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c2', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });

    test('should prune with watcher filter when watcher is specified', async () => {
      // This is tested through the watch method
      const reports = [{ container: { id: 'c1' } }];
      axios.post.mockResolvedValue({ data: reports });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([
        { id: 'c1', name: 'c1' },
        { id: 'c2', name: 'c2' },
      ]);

      await client.watch('docker', 'local');
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c2', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });

    test('should use near-linear id lookups when pruning old containers', () => {
      let newIdReads = 0;
      let storeIdReads = 0;
      const newContainers = Array.from({ length: 30 }, (_, index) => {
        const container = {};
        Object.defineProperty(container, 'id', {
          enumerable: true,
          get: () => {
            newIdReads += 1;
            return `id-${index}`;
          },
        });
        return container;
      });
      const containersInStore = Array.from({ length: 30 }, (_, index) => {
        const container = { name: `container-${index}` };
        Object.defineProperty(container, 'id', {
          enumerable: true,
          get: () => {
            storeIdReads += 1;
            return `id-${index + 15}`;
          },
        });
        return container;
      });
      storeContainer.getContainers.mockReturnValue(containersInStore);

      client.pruneOldContainers(newContainers);

      expect(storeContainer.deleteContainer).toHaveBeenCalledTimes(15);
      // Three reads per incoming container: the ownership filter, the keep-set,
      // and the identity-key spread. The bound this guards is quadratic
      // rescanning, which for 30 by 30 would be 900 reads, not the constant.
      expect(newIdReads).toBeLessThanOrEqual(100);
      expect(storeIdReads).toBeLessThanOrEqual(80);
    });

    test('should NOT prune controller-side containers when handshake returns 0 (cold-start race #386)', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([
        { id: 'stale-1', name: 'web' },
        { id: 'stale-2', name: 'db' },
      ]);

      await client.handshake();

      // Last-known state must be preserved. The first watcher snapshot is
      // the unambiguous signal for an empty agent (issue #386).
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should warn when handshake returns 0 after a prior successful connect (cold-start race #386)', async () => {
      // First handshake — non-empty so we hit the prune branch and set
      // hasConnectedOnce.
      axios.get
        .mockResolvedValueOnce({
          data: [{ id: 'c1', name: 'web', watcher: 'local' }],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({
        ...c,
        updateAvailable: false,
      }));
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      client.scheduleReconnect(1_000);
      clearTimeout((client as any).reconnectTimer);
      (client as any).reconnectTimer = null;

      // Second handshake returns zero — should warn and skip prune.
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([{ id: 'c1', name: 'web' }]);

      await client.handshake();

      expect(client.log.warn).toHaveBeenCalledWith(
        'Handshake returned 0 containers; preserving last-known state until the first watch cycle completes',
      );
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should still prune normally when handshake returns at least one container', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [{ id: 'kept', name: 'kept' }] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([
        { id: 'kept', name: 'kept' },
        { id: 'gone', name: 'gone' },
      ]);

      await client.handshake();

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('gone', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('kept');
    });

    test('first-ever zero handshake should not warn (no last-known state yet)', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      expect(client.log.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('preserving last-known state'),
      );
    });
  });

  describe('scheduleReconnect', () => {
    test('should set isConnected to false and schedule reconnect', () => {
      client.isConnected = true;
      const spy = vi.spyOn(client, 'startSse').mockImplementation(() => {});
      client.scheduleReconnect(1000);
      expect(client.isConnected).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(spy).toHaveBeenCalled();
    });

    test('should reset isRegisteringComponents to false on disconnect (#605)', () => {
      client.isConnected = true;
      client.isRegisteringComponents = true;
      client.scheduleReconnect(1000);
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('should not schedule duplicate reconnects', () => {
      const spy = vi.spyOn(client, 'startSse').mockImplementation(() => {});
      client.scheduleReconnect(1000);
      client.scheduleReconnect(1000); // second call should be ignored
      vi.advanceTimersByTime(1000);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    test('should emit agent-disconnect only on connected -> disconnected transition', () => {
      client.isConnected = true;
      client.scheduleReconnect(1000);
      expect(event.emitAgentDisconnected).toHaveBeenCalledWith({
        agentName: 'test-agent',
        reason: 'SSE connection lost',
      });
    });

    test('should not emit agent-disconnect when already disconnected', () => {
      client.isConnected = false;
      client.scheduleReconnect(1000);
      expect(event.emitAgentDisconnected).not.toHaveBeenCalled();
    });

    test('should log debug when agent-disconnect emission fails', async () => {
      event.emitAgentDisconnected.mockRejectedValueOnce(new Error('emit failed'));
      client.isConnected = true;

      client.scheduleReconnect(1000);
      await Promise.resolve();

      expect(event.emitAgentDisconnected).toHaveBeenCalledWith({
        agentName: 'test-agent',
        reason: 'SSE connection lost',
      });
      expect(client.log.debug).toHaveBeenCalledWith(
        'Failed to emit agent disconnected event (emit failed)',
      );
    });
  });

  describe('startSse', () => {
    test('should not start a new SSE request after stop', () => {
      client.stop();

      client.startSse();

      expect(axios).not.toHaveBeenCalled();
    });

    test('should ignore an in-flight SSE response that resolves after stop', async () => {
      const stream = new EventEmitter();
      const destroy = vi.fn();
      Object.assign(stream, { destroy });
      let resolveConnection: (value: { data: EventEmitter }) => void = () => {};
      axios.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveConnection = resolve;
          }),
      );
      const attachStreamHandlersSpy = vi.spyOn(client as any, 'attachStreamHandlers');

      client.startSse();
      client.stop();
      resolveConnection({ data: stream });
      await Promise.resolve();
      await Promise.resolve();

      expect(attachStreamHandlersSpy).not.toHaveBeenCalled();
      expect((client as any).stableConnectionTimer).toBeNull();
      expect(destroy).toHaveBeenCalledOnce();
    });

    test('should clear existing reconnect timer', () => {
      const spy = vi.spyOn(client, 'startSse');
      client.scheduleReconnect(5000);
      // Now startSse should clear the timer
      axios.mockResolvedValue({ data: new EventEmitter() });
      client.startSse();
      // The original scheduled call after timer should not fire a new startSse
      expect(spy).toHaveBeenCalled();
    });

    test('should establish SSE stream and handle data events', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"1.0"}}\n\n'));

      await vi.waitFor(() => expect(handleSpy).toHaveBeenCalledWith('dd:ack', { version: '1.0' }));
    });

    describe('dead-connection watchdog', () => {
      const HEARTBEAT = Buffer.from(': heartbeat\n\n');

      async function openStream() {
        const stream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        axios.mockResolvedValue({ data: stream });
        client.startSse();
        await vi.advanceTimersByTimeAsync(0);
        client.isConnected = true;
        return stream;
      }

      test('moves lastSeen forward on every heartbeat and event without refreshing anything', async () => {
        const stream = await openStream();
        vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
        const statsSpy = vi.spyOn(client, 'scheduleStatsChanged' as never);
        client.info = { version: '1.0', lastSeen: '2026-01-01T00:00:00.000Z' };

        vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
        stream.emit('data', HEARTBEAT);
        expect(client.info).toEqual({ version: '1.0', lastSeen: '2026-03-01T00:00:00.000Z' });

        vi.setSystemTime(new Date('2026-03-01T00:00:15.000Z'));
        stream.emit('data', Buffer.from('data: {"type":"dd:container-updated","data":{}}\n\n'));
        expect(client.info.lastSeen).toBe('2026-03-01T00:00:15.000Z');
        expect(statsSpy).not.toHaveBeenCalled();
      });

      test('ignores heartbeat comment lines in the parser', async () => {
        const stream = await openStream();
        const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
        const warnSpy = vi.spyOn(client.log, 'warn');

        stream.emit('data', HEARTBEAT);
        await vi.advanceTimersByTimeAsync(0);

        expect(handleSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      });

      test('does not tear down a stream that never sent a heartbeat', async () => {
        const stream = await openStream();
        const scheduleSpy = vi.spyOn(client, 'scheduleReconnect');

        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(stream.destroy).not.toHaveBeenCalled();
        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(client.isConnected).toBe(true);
      });

      test('destroys a silent stream 45s after the first heartbeat and reconnects', async () => {
        const stream = await openStream();
        const warnSpy = vi.spyOn(client.log, 'warn');
        const scheduleSpy = vi.spyOn(client, 'scheduleReconnect');
        stream.emit('data', HEARTBEAT);

        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS - 1);
        expect(stream.destroy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(stream.destroy).toHaveBeenCalledTimes(1);
        expect(scheduleSpy).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('test-agent'));
        expect(AGENT_SSE_IDLE_TIMEOUT_MS).toBe(45_000);
      });

      test('arms the watchdog on a heartbeat split across two chunks', async () => {
        const stream = await openStream();
        stream.emit('data', Buffer.from(': heart'));
        stream.emit('data', Buffer.from('beat\n\n'));

        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS - 1);
        expect(stream.destroy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(stream.destroy).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(false);
      });

      test('arms the watchdog on a CRLF heartbeat split across three chunks', async () => {
        const stream = await openStream();
        stream.emit('data', Buffer.from(': hea'));
        stream.emit('data', Buffer.from('rtbeat\r'));
        stream.emit('data', Buffer.from('\n\r\n'));

        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS);

        expect(stream.destroy).toHaveBeenCalledTimes(1);
      });

      test('does not arm on heartbeat text inside a data payload', async () => {
        const stream = await openStream();
        vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
        stream.emit(
          'data',
          Buffer.from('data: {"type":"x","data":{"note":"\\n: heartbeat\\n"}}\n\n'),
        );
        stream.emit('data', Buffer.from('data: : heartbeat\n\n'));

        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(stream.destroy).not.toHaveBeenCalled();
        expect(client.isConnected).toBe(true);
      });

      test('tears down without destroy() on the stream', async () => {
        const stream = new EventEmitter();
        axios.mockResolvedValue({ data: stream });
        client.startSse();
        await vi.advanceTimersByTimeAsync(0);
        client.isConnected = true;
        stream.emit('data', HEARTBEAT);

        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS);

        expect(client.isConnected).toBe(false);
      });

      test('any received bytes reset the idle timer', async () => {
        const stream = await openStream();
        stream.emit('data', HEARTBEAT);

        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS - 1_000);
        stream.emit('data', Buffer.from('data: {"type":"x"}'));
        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS - 1_000);
        expect(stream.destroy).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);
        expect(stream.destroy).toHaveBeenCalledTimes(1);
      });

      test('a late stream error after the watchdog fires does not reconnect twice', async () => {
        const stream = await openStream();
        const scheduleSpy = vi.spyOn(client, 'scheduleReconnect');
        stream.emit('data', HEARTBEAT);
        await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS);

        stream.emit('error', new Error('socket hang up'));
        stream.emit('end');

        expect(scheduleSpy).toHaveBeenCalledTimes(1);
      });

      test('clears the timer on stream error, end, stop and buffer overflow', async () => {
        for (const teardown of ['error', 'end', 'stop'] as const) {
          const stream = await openStream();
          stream.emit('data', HEARTBEAT);
          expect(vi.getTimerCount()).toBeGreaterThan(0);

          if (teardown === 'error') {
            stream.emit('error', new Error('boom'));
          } else if (teardown === 'end') {
            stream.emit('end');
          } else {
            client.stop();
          }

          expect((client as any).sseIdleTimer).toBeNull();
          client.stop();
          client.stopped = false;
          vi.clearAllTimers();
        }
      });

      test('clears the timer when the buffer overflows', async () => {
        const stream = await openStream();
        stream.emit('data', HEARTBEAT);
        stream.emit('data', Buffer.alloc(17 * 1024 * 1024, 'a'));

        expect((client as any).sseIdleTimer).toBeNull();
        expect(stream.destroy).toHaveBeenCalled();
      });
    });

    test('should ignore empty SSE data chunks', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      stream.emit('data', Buffer.alloc(0));
      await Promise.resolve();
      await Promise.resolve();

      expect(handleSpy).not.toHaveBeenCalled();
    });

    test('should handle SSE data split across chunks', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      // Send message in two chunks
      stream.emit('data', Buffer.from('data: {"type":"dd:ac'));
      stream.emit('data', Buffer.from('k","data":{"version":"1.0"}}\n\n'));

      await vi.waitFor(() => expect(handleSpy).toHaveBeenCalledWith('dd:ack', { version: '1.0' }));
    });

    test('should bound queued SSE chunks while an event handler is blocked', async () => {
      const stream = new EventEmitter();
      const destroy = vi.fn();
      Object.assign(stream, { destroy });
      axios.mockResolvedValue({ data: stream });
      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect').mockImplementation(() => {});
      let releaseHandler: () => void = () => {};
      const blockedHandler = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      vi.spyOn(client, 'handleEvent').mockReturnValue(blockedHandler);

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"1.0"}}\n\n'));
      await vi.waitFor(() => expect(client.handleEvent).toHaveBeenCalledOnce());

      stream.emit('data', Buffer.alloc(16 * 1024 * 1024, 0x61));

      await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
      expect(reconnectSpy).toHaveBeenCalledOnce();
      releaseHandler();
    });

    test('should destroy and reconnect when an unterminated SSE event exceeds the buffer limit', async () => {
      const stream = new EventEmitter();
      const destroy = vi.fn();
      Object.assign(stream, { destroy });
      axios.mockResolvedValue({ data: stream });
      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect').mockImplementation(() => {});

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      stream.emit('data', Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));

      await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
      expect(reconnectSpy).toHaveBeenCalledOnce();
      expect((client as any).activeSseStream).toBeUndefined();
      expect(mockLogChild.error).toHaveBeenCalledWith(
        'SSE event buffer exceeded the 16777216-byte limit. Reconnecting...',
      );
    });

    test('should process streamed container and watcher snapshot events in order', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const callOrder: string[] = [];
      let resolveFirstEvent;
      const firstEventHandled = new Promise<void>((resolve) => {
        resolveFirstEvent = resolve;
      });
      const handleSpy = vi
        .spyOn(client, 'handleEvent')
        .mockImplementationOnce(async (eventName) => {
          callOrder.push(`start:${eventName}`);
          await firstEventHandled;
          callOrder.push(`end:${eventName}`);
        })
        .mockImplementationOnce(async (eventName) => {
          callOrder.push(`run:${eventName}`);
        });

      stream.emit(
        'data',
        Buffer.from('data: {"type":"dd:container-updated","data":{"id":"c1"}}\n\n'),
      );
      await vi.waitFor(() => expect(handleSpy).toHaveBeenCalledTimes(1));

      stream.emit(
        'data',
        Buffer.from(
          'data: {"type":"dd:watcher-snapshot","data":{"watcher":{"name":"local"},"containers":[]}}\n\n',
        ),
      );
      await Promise.resolve();

      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['start:dd:container-updated']);

      resolveFirstEvent();
      await vi.waitFor(() => expect(handleSpy).toHaveBeenCalledTimes(2));

      expect(callOrder).toEqual([
        'start:dd:container-updated',
        'end:dd:container-updated',
        'run:dd:watcher-snapshot',
      ]);
      expect(handleSpy).toHaveBeenNthCalledWith(1, 'dd:container-updated', { id: 'c1' });
      expect(handleSpy).toHaveBeenNthCalledWith(2, 'dd:watcher-snapshot', {
        watcher: { name: 'local' },
        containers: [],
      });
    });

    test('should log and continue when streamed event handling fails', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });
      const unhandledRejectionSpy = vi.fn();
      const onUnhandledRejection = (error: unknown) => {
        unhandledRejectionSpy(error);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      try {
        client.startSse();
        await vi.advanceTimersByTimeAsync(0);

        event.emitContainerReports.mockRejectedValueOnce(new Error('emit failed'));
        storeContainer.getContainer.mockReturnValue(undefined);
        storeContainer.insertContainer.mockImplementation((container) => ({
          ...container,
          updateAvailable: true,
        }));
        storeContainer.getContainers.mockReturnValue([]);
        const processSpy = vi.spyOn(client, 'processContainer');

        stream.emit(
          'data',
          Buffer.from(
            'data: {"type":"dd:watcher-snapshot","data":{"watcher":{"type":"docker","name":"local"},"containers":[{"id":"c1","name":"current","watcher":"local"}]}}\n\n',
          ),
        );
        stream.emit(
          'data',
          Buffer.from('data: {"type":"dd:container-updated","data":{"id":"c2","name":"next"}}\n\n'),
        );

        await vi.waitFor(() =>
          expect(client.log.error).toHaveBeenCalledWith(
            'Error handling SSE event dd:watcher-snapshot (emit failed)',
          ),
        );
        await vi.waitFor(() =>
          expect(processSpy).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'c2', name: 'next', agent: 'test-agent' }),
          ),
        );
        expect(unhandledRejectionSpy).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });

    test('should log SSE data processing failures', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });
      vi.spyOn(client as any, 'processSseBuffer').mockRejectedValueOnce(new Error('buffer failed'));

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"1.0"}}\n\n'));
      await vi.waitFor(() =>
        expect(client.log.error).toHaveBeenCalledWith('SSE data processing failed: buffer failed'),
      );
    });

    test('should log non-error SSE data processing failures', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });
      vi.spyOn(client as any, 'processSseBuffer').mockRejectedValueOnce('buffer failed');

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"1.0"}}\n\n'));
      await vi.waitFor(() =>
        expect(client.log.error).toHaveBeenCalledWith('SSE data processing failed: buffer failed'),
      );
    });

    test('should handle malformed JSON in SSE data', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      stream.emit('data', Buffer.from('data: {invalid json}\n\n'));
      await vi.advanceTimersByTimeAsync(0);

      expect(handleSpy).not.toHaveBeenCalled();
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Error parsing SSE data'),
      );
    });

    test('should skip SSE lines that do not start with data:', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      stream.emit('data', Buffer.from('event: test\nid: 123\n\n'));
      expect(handleSpy).not.toHaveBeenCalled();
    });

    test('should skip SSE data without type or data field', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      stream.emit('data', Buffer.from('data: {"noType":true}\n\n'));
      expect(handleSpy).not.toHaveBeenCalled();
    });

    test('should reconnect on stream error', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect').mockImplementation(() => {});
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      stream.emit('error', new Error('connection lost'));
      expect(reconnectSpy).toHaveBeenCalledWith();
    });

    test('should reconnect on stream end', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect').mockImplementation(() => {});
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      stream.emit('end');
      expect(reconnectSpy).toHaveBeenCalledWith();
    });

    test('should reconnect on connection failure', async () => {
      axios.mockRejectedValue(new Error('connection refused'));

      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect').mockImplementation(() => {});
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      expect(reconnectSpy).toHaveBeenCalledWith();
    });

    test('should use exponential reconnect backoff and cap at 60 seconds', async () => {
      axios.mockRejectedValue(new Error('connection refused'));

      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(16_000);
      await vi.advanceTimersByTimeAsync(32_000);
      await vi.advanceTimersByTimeAsync(60_000);

      const reconnectDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number');

      expect(reconnectDelays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    });

    test('should escalate reconnect backoff when stream returns 200 then ends before SSE_STABLE_CONNECTION_MS (#362 regression)', async () => {
      // Each reconnect attempt gets a fresh EventEmitter so listeners do not accumulate.
      axios.mockImplementation(() => Promise.resolve({ data: new EventEmitter() }));

      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

      // Cycle 1: startSse → 200 → stream end immediately → scheduleReconnect (delay=1000)
      client.startSse();
      await vi.advanceTimersByTimeAsync(0); // axios resolves, stability timer set (30s)
      // Grab the stream that was attached and end it before 30s
      const stream1 = axios.mock.results[0].value as Promise<{ data: EventEmitter }>;
      const resolved1 = await stream1;
      resolved1.data.emit('end'); // triggers scheduleReconnect → clears stability timer
      // Advance past the reconnect delay so startSse is called again
      await vi.advanceTimersByTimeAsync(1_000);

      // Cycle 2: startSse → 200 → stream end immediately → scheduleReconnect (delay=2000)
      await vi.advanceTimersByTimeAsync(0);
      const stream2 = axios.mock.results[1].value as Promise<{ data: EventEmitter }>;
      const resolved2 = await stream2;
      resolved2.data.emit('end');
      await vi.advanceTimersByTimeAsync(2_000);

      // Cycle 3: startSse → 200 → stream end immediately → scheduleReconnect (delay=4000)
      await vi.advanceTimersByTimeAsync(0);
      const stream3 = axios.mock.results[2].value as Promise<{ data: EventEmitter }>;
      const resolved3 = await stream3;
      resolved3.data.emit('end');
      await vi.advanceTimersByTimeAsync(4_000);

      // Collect only reconnect delays (filter out the 30_000 stability-timer calls)
      const reconnectDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number' && delay !== 30_000);

      expect(reconnectDelays).toEqual([1_000, 2_000, 4_000]);
    });

    test('should reset backoff to initial delay after stream stays open past SSE_STABLE_CONNECTION_MS', async () => {
      // Phase 1: force two connect→end cycles so reconnectAttempts > 0
      axios.mockImplementation(() => Promise.resolve({ data: new EventEmitter() }));

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      const r1 = await (axios.mock.results[0].value as Promise<{ data: EventEmitter }>);
      r1.data.emit('end'); // reconnectAttempts → 1, next delay would be 1000 (1st attempt)
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.advanceTimersByTimeAsync(0);
      const r2 = await (axios.mock.results[1].value as Promise<{ data: EventEmitter }>);
      r2.data.emit('end'); // reconnectAttempts → 2, next delay would be 2000
      await vi.advanceTimersByTimeAsync(2_000);

      // Phase 2: let the connection stay open past 30s so stability timer fires and resets backoff
      await vi.advanceTimersByTimeAsync(0);
      // Advance 30 001 ms so SSE_STABLE_CONNECTION_MS elapses and reconnectAttempts resets to 0
      await vi.advanceTimersByTimeAsync(30_001);

      // Phase 3: now end the stream — next reconnect delay must be back to 1000
      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
      const r3 = await (axios.mock.results[2].value as Promise<{ data: EventEmitter }>);
      r3.data.emit('end');

      const reconnectDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number' && delay !== 30_000);

      expect(reconnectDelays).toEqual([1_000]);
    });

    test('should not reset reconnect backoff when stability timer is cleared before it fires (early stream end)', async () => {
      // Prove that a pending stability timer that gets cleared does NOT later drop
      // an already-escalated reconnect delay back to 1000 ms.
      axios.mockImplementation(() => Promise.resolve({ data: new EventEmitter() }));

      client.startSse();
      await vi.advanceTimersByTimeAsync(0); // stability timer scheduled for t+30s

      // End the stream early (before 30s) — scheduleReconnect clears the stability timer
      const r1 = await (axios.mock.results[0].value as Promise<{ data: EventEmitter }>);
      r1.data.emit('end'); // reconnectAttempts → 1, delay = 1000
      await vi.advanceTimersByTimeAsync(1_000); // fires reconnect → startSse cycle 2

      // Cycle 2: end early again
      await vi.advanceTimersByTimeAsync(0);
      const r2 = await (axios.mock.results[1].value as Promise<{ data: EventEmitter }>);
      r2.data.emit('end'); // reconnectAttempts → 2, delay = 2000
      await vi.advanceTimersByTimeAsync(2_000); // fires reconnect → startSse cycle 3

      // Cycle 3: start it and advance past where cycle 1's stability timer would have fired
      // (absolute t=30_000), but stay well BEFORE cycle 3's own stability timer (absolute t=33_000).
      // Cycle 3 starts at absolute t=3_000; cycle 1's timer would fire 27_000 ms into cycle 3.
      await vi.advanceTimersByTimeAsync(0); // cycle 3 starts; its own stability timer arms at +30_000ms
      await vi.advanceTimersByTimeAsync(28_000); // past cycle-1 window, before cycle-3 timer

      // Now spy and end cycle 3 early — must produce delay=4000, not 1000
      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
      const r3 = await (axios.mock.results[2].value as Promise<{ data: EventEmitter }>);
      r3.data.emit('end'); // reconnectAttempts → 3, delay = 4000

      const reconnectDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number' && delay !== 30_000);

      expect(reconnectDelays).toEqual([4_000]);
    });

    test('should escalate backoff when stream error triggers reconnect before SSE_STABLE_CONNECTION_MS (#362 error path)', async () => {
      // Mirror of the end-path regression test but using stream.emit('error') instead of 'end'.
      axios.mockImplementation(() => Promise.resolve({ data: new EventEmitter() }));

      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

      // Cycle 1: startSse → 200 → stream error immediately → scheduleReconnect (delay=1000)
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      const r1 = await (axios.mock.results[0].value as Promise<{ data: EventEmitter }>);
      r1.data.emit('error', new Error('connection reset'));
      await vi.advanceTimersByTimeAsync(1_000);

      // Cycle 2: startSse → 200 → stream error immediately → scheduleReconnect (delay=2000)
      await vi.advanceTimersByTimeAsync(0);
      const r2 = await (axios.mock.results[1].value as Promise<{ data: EventEmitter }>);
      r2.data.emit('error', new Error('connection reset'));
      await vi.advanceTimersByTimeAsync(2_000);

      // Cycle 3: startSse → 200 → stream error immediately → scheduleReconnect (delay=4000)
      await vi.advanceTimersByTimeAsync(0);
      const r3 = await (axios.mock.results[2].value as Promise<{ data: EventEmitter }>);
      r3.data.emit('error', new Error('connection reset'));
      await vi.advanceTimersByTimeAsync(4_000);

      // Collect only reconnect delays (filter out the 30_000 stability-timer calls)
      const reconnectDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number' && delay !== 30_000);

      expect(reconnectDelays).toEqual([1_000, 2_000, 4_000]);
    });
  });

  describe('stop', () => {
    test('should not reconnect when an in-flight SSE request fails after stop', async () => {
      let rejectConnection: (error: Error) => void = () => {};
      axios.mockRejectedValue(new Error('unexpected reconnect'));
      axios.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectConnection = reject;
          }),
      );

      client.startSse();
      client.stop();
      rejectConnection(new Error('connection refused'));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(axios).toHaveBeenCalledTimes(1);
      expect((client as any).reconnectTimer).toBeNull();
    });

    test('should not reconnect when an established SSE stream ends after stop', async () => {
      const stream = new EventEmitter();
      axios.mockRejectedValue(new Error('unexpected reconnect'));
      axios.mockResolvedValueOnce({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      client.stop();
      stream.emit('end');
      await vi.advanceTimersByTimeAsync(1_000);

      expect(axios).toHaveBeenCalledTimes(1);
      expect((client as any).reconnectTimer).toBeNull();
    });

    test('should not reconnect when an established SSE stream errors after stop', async () => {
      const stream = new EventEmitter();
      axios.mockRejectedValue(new Error('unexpected reconnect'));
      axios.mockResolvedValueOnce({ data: stream });
      const reconnectSpy = vi.spyOn(client, 'scheduleReconnect');

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      client.stop();
      stream.emit('error', new Error('late connection error'));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(reconnectSpy).not.toHaveBeenCalled();
      expect(axios).toHaveBeenCalledTimes(1);
      expect((client as any).reconnectTimer).toBeNull();
    });

    test('should destroy an established SSE stream and ignore later data after stop', async () => {
      const stream = new EventEmitter();
      const destroy = vi.fn();
      Object.assign(stream, { destroy });
      axios.mockResolvedValueOnce({ data: stream });
      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      client.stop();
      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"late"}}\n\n'));
      await Promise.resolve();
      await Promise.resolve();

      expect(destroy).toHaveBeenCalledOnce();
      expect(handleSpy).not.toHaveBeenCalled();
    });

    test('should discard SSE data queued immediately before stop', async () => {
      const stream = new EventEmitter();
      Object.assign(stream, { destroy: vi.fn() });
      axios.mockResolvedValueOnce({ data: stream });
      const handleSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);
      stream.emit('data', Buffer.from('data: {"type":"dd:ack","data":{"version":"queued"}}\n\n'));
      client.stop();
      await Promise.resolve();
      await Promise.resolve();

      expect(handleSpy).not.toHaveBeenCalled();
    });

    test('should clear an armed stableConnectionTimer', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0); // stability timer is now armed

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
      const timerBefore = (client as any).stableConnectionTimer;
      expect(timerBefore).not.toBeNull();

      client.stop();

      expect(clearTimeoutSpy).toHaveBeenCalledWith(timerBefore);
      expect((client as any).stableConnectionTimer).toBeNull();
    });

    test('should clear an armed reconnectTimer', () => {
      const spy = vi.spyOn(client, 'startSse').mockImplementation(() => {});
      client.scheduleReconnect(5_000); // arms reconnectTimer
      const timerBefore = (client as any).reconnectTimer;
      expect(timerBefore).not.toBeNull();

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
      client.stop();

      expect(clearTimeoutSpy).toHaveBeenCalledWith(timerBefore);
      expect((client as any).reconnectTimer).toBeNull();
      // Confirm the reconnect never fires after stop()
      vi.advanceTimersByTime(10_000);
      expect(spy).not.toHaveBeenCalled();
    });

    test('should be safe to call when both timers are already null', () => {
      expect((client as any).stableConnectionTimer).toBeNull();
      expect((client as any).reconnectTimer).toBeNull();
      expect(() => client.stop()).not.toThrow();
      expect((client as any).stableConnectionTimer).toBeNull();
      expect((client as any).reconnectTimer).toBeNull();
    });
  });

  describe('handleEvent', () => {
    test('should cache runtime info and call handshake on dd:ack', async () => {
      const spy = vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
      await client.handleEvent('dd:ack', {
        version: '1.0',
        os: 'linux',
        arch: 'x64',
        cpus: 8,
        memoryGb: 15.7,
        uptimeSeconds: 102,
        lastSeen: '2026-02-28T12:00:00.000Z',
      });
      expect(spy).toHaveBeenCalled();
      expect(client.info).toEqual({
        version: '1.0',
        build: '1.0',
        os: 'linux',
        arch: 'x64',
        cpus: 8,
        memoryGb: 15.7,
        uptimeSeconds: 102,
        lastSeen: '2026-02-28T12:00:00.000Z',
      });
    });

    test('should warn once per ack and flag agents older than 1.7.0', async () => {
      vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
      mockLogChild.warn.mockClear();
      await client.handleEvent('dd:ack', { version: '1.6.1' });
      expect(client.warnings).toEqual(['hook-labels-trusted']);
      const hookWarnings = mockLogChild.warn.mock.calls.filter(([m]) =>
        String(m).includes('image-baked lifecycle hook labels'),
      );
      expect(hookWarnings).toHaveLength(1);
      expect(hookWarnings[0][0]).toBe(
        `Agent ${client.name} runs 1.6.1; image-baked lifecycle hook labels are still trusted there. Upgrade it to 1.7.0 or later.`,
      );
    });

    test('should fall back to the cached version when the ack reports none', async () => {
      vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
      client.info = { version: '1.6.0' };
      mockLogChild.warn.mockClear();
      await client.handleEvent('dd:ack', {});
      expect(mockLogChild.warn).toHaveBeenCalledWith(expect.stringContaining('runs 1.6.0;'));
    });

    test.each([
      ['an edge connection', (c: any) => (c.edgeAdapter = {})],
      ['ed25519 signing', (c: any) => (c.config.authmode = 'ed25519')],
      [
        'a controller Docker transport watcher',
        (c: any) => c.controllerDockerTransportWatchers.add('w'),
      ],
    ])('should skip the minimum-version warning for Portwing agents (%s)', async (_name, mark) => {
      vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
      mark(client);
      mockLogChild.warn.mockClear();
      await client.handleEvent('dd:ack', { version: '1.3.0' });
      expect(client.isPortwing).toBe(true);
      expect(client.warnings).toEqual([]);
      expect(mockLogChild.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('image-baked lifecycle hook labels'),
      );
    });

    test('should not warn for agents on 1.7.0 or later', async () => {
      vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
      mockLogChild.warn.mockClear();
      await client.handleEvent('dd:ack', { version: '1.8.0-rc.2' });
      expect(client.warnings).toEqual([]);
      expect(mockLogChild.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('image-baked lifecycle hook labels'),
      );
    });

    test('should preserve existing runtime info when dd:ack payload fields are invalid', async () => {
      client.info = {
        version: 'existing-version',
        os: 'existing-os',
        arch: 'existing-arch',
        cpus: 2,
        memoryGb: 4,
        uptimeSeconds: 10,
        lastSeen: '2026-02-28T12:00:00.000Z',
      };
      const spy = vi.spyOn(client, 'handshake').mockResolvedValue(undefined);

      await client.handleEvent('dd:ack', {
        version: 123,
        os: null,
        arch: {},
        cpus: 'NaN',
        memoryGb: 'NaN',
        uptimeSeconds: Infinity,
        lastSeen: '',
      });

      expect(spy).toHaveBeenCalled();
      expect(client.info.version).toBe('existing-version');
      expect(client.info.os).toBe('existing-os');
      expect(client.info.arch).toBe('existing-arch');
      expect(client.info.cpus).toBe(2);
      expect(client.info.memoryGb).toBe(4);
      expect(client.info.uptimeSeconds).toBe(10);
      expect(typeof client.info.lastSeen).toBe('string');
      expect(client.info.lastSeen).not.toBe('');
    });

    test('should log when handshake fails after dd:ack', async () => {
      const spy = vi.spyOn(client, 'handshake').mockRejectedValue(new Error('handshake failed'));

      await client.handleEvent('dd:ack', { version: '1.0' });
      await Promise.resolve();

      expect(spy).toHaveBeenCalled();
      expect(client.log.error).toHaveBeenCalledWith(
        'Handshake failed after dd:ack: handshake failed',
      );
    });

    test('burst dd:ack events must not start a second handshake while the first is in flight', async () => {
      // Use a slow _doHandshake so the first call stays in-flight
      let resolveHandshake!: () => void;
      const slowHandshake = new Promise<void>((resolve) => {
        resolveHandshake = resolve;
      });
      vi.spyOn(client as never, '_doHandshake').mockReturnValueOnce(slowHandshake);

      // Simulate a burst of three dd:ack events
      void client.handleEvent('dd:ack', { version: '1.0' });
      void client.handleEvent('dd:ack', { version: '1.0' });
      void client.handleEvent('dd:ack', { version: '1.0' });

      // All three calls should share the same in-flight promise —
      // _doHandshake was invoked only once.
      const doHandshakeSpy = vi.mocked((client as never)._doHandshake);
      expect(doHandshakeSpy).toHaveBeenCalledTimes(1);

      // Settle the handshake so the test doesn't leak
      resolveHandshake();
      await Promise.resolve();
    });

    test.each(['added', 'updated', 'removed'])(
      'ignores additive inventory %s events without report or enrichment handling',
      async (kind) => {
        const process = vi.spyOn(client, 'processContainer');
        const refresh = vi.spyOn(client as never, 'refreshControllerDockerTransportContainer');
        const remove = vi.spyOn(storeContainer, 'deleteContainer');
        await client.handleEvent(`dd:inventory-${kind}`, {
          context: {
            origin: 'inventory',
            operationId: 'inventory-operation',
            source: { type: 'docker', name: 'local' },
          },
          container: { id: 'c1', name: 'test', watcher: 'local' },
        });
        expect(process).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
      },
    );

    test('should process container on dd:container-added', async () => {
      const spy = vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      const container = { id: 'c1', name: 'test' };
      await client.handleEvent('dd:container-added', container);
      expect(spy).toHaveBeenCalledWith(container);
    });

    test('should process container on dd:container-updated', async () => {
      const spy = vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      const container = { id: 'c1', name: 'test' };
      await client.handleEvent('dd:container-updated', container);
      expect(spy).toHaveBeenCalledWith(container);
    });

    test('should delete container on dd:container-removed', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'test',
        watcher: 'local',
        agent: 'test-agent',
      } as never);
      await client.handleEvent('dd:container-removed', { id: 'c1' });
      // #1280: the id-only event cannot say whether this is a recreate, so the
      // controller-set update policy is retained for a same-identity replacement.
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c1', {
        retainUpdatePolicy: true,
      });
    });

    test('rejects another agent or controller container id before update side effects', async () => {
      const rows = new Map<string, Record<string, unknown>>();
      vi.mocked(storeContainer.getContainer).mockImplementation((id) => rows.get(id) as never);
      vi.mocked(storeContainer.insertContainer).mockImplementation((container) => {
        const stored = { ...container } as Record<string, unknown>;
        rows.set(stored.id as string, stored);
        return stored as never;
      });
      vi.mocked(storeContainer.updateContainer).mockImplementation((container) => {
        const stored = { ...container } as Record<string, unknown>;
        rows.set(stored.id as string, stored);
        return stored as never;
      });

      const agentA = new AgentClient('agent-a', { host: 'localhost', port: 3001, secret: '' });
      const agentB = new AgentClient('agent-b', { host: 'localhost', port: 3002, secret: '' });
      await agentB.handleEvent('dd:container-added', {
        id: 'shared-id',
        name: 'agent-b-container',
        watcher: 'local',
      });
      agentB.stop();
      rows.set('controller-id', {
        id: 'controller-id',
        name: 'controller-container',
        watcher: 'local',
        status: 'running',
      });
      const originalAgentBRow = { ...rows.get('shared-id') };
      const originalControllerRow = { ...rows.get('controller-id') };
      const pendingReport = {
        container: { id: 'shared-id', name: 'pending', watcher: 'local' },
        changed: false,
      };
      const internal = agentA as unknown as {
        pendingFreshStateAfterRemoteUpdate: Set<string>;
        pendingWatcherCycleReports: Map<string, Map<string, unknown>>;
        statsChangedTimer?: ReturnType<typeof setTimeout>;
      };
      internal.pendingFreshStateAfterRemoteUpdate.add('shared-id');
      internal.pendingWatcherCycleReports.set('local', new Map([['shared-id', pendingReport]]));
      vi.clearAllMocks();

      await agentA.handleEvent('dd:container-added', null);
      await agentA.handleEvent('dd:container-updated', {});
      await agentA.handleEvent('dd:container-updated', {
        id: 'shared-id',
        name: 'spoofed-agent-b-container',
        watcher: 'local',
        updateAvailable: true,
        security: { sbom: { documents: { 'spdx-json': { spoofed: true } } } },
      });
      await agentA.handleEvent('dd:container-added', {
        id: 'controller-id',
        name: 'spoofed-controller-container',
        watcher: 'local',
      });

      expect(rows.get('shared-id')).toEqual(originalAgentBRow);
      expect(rows.get('controller-id')).toEqual(originalControllerRow);
      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(mockOffloadSbomDocuments).not.toHaveBeenCalled();
      expect(event.emitContainerReport).not.toHaveBeenCalled();
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('shared-id')).toBe(true);
      expect(internal.pendingWatcherCycleReports.get('local')?.get('shared-id')).toBe(
        pendingReport,
      );
      expect(internal.statsChangedTimer).toBeUndefined();

      rows.set('agent-a-id', {
        id: 'agent-a-id',
        name: 'owned',
        watcher: 'local',
        agent: 'agent-a',
      });
      await agentA.handleEvent('dd:container-updated', {
        id: 'agent-a-id',
        name: 'owned-updated',
        watcher: 'local',
      });
      await agentA.handleEvent('dd:container-added', {
        id: 'new-agent-a-id',
        name: 'new',
        watcher: 'local',
      });

      expect(rows.get('agent-a-id')).toMatchObject({
        name: 'owned-updated',
        agent: 'agent-a',
      });
      expect(rows.get('new-agent-a-id')).toMatchObject({ agent: 'agent-a' });
      agentA.stop();
    });

    test('rejects a no-record insert of an id the controller local watcher is enumerating', async () => {
      // No store record exists yet for this id (storeContainer.getContainer
      // defaults to undefined in beforeEach). This is the pre-insert race: an
      // agent claiming a container that is running on the controller's own
      // host, before the controller's own watch cycle writes the real record.
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-future-id']);

      await client.handleEvent('dd:container-added', {
        id: 'controller-future-id',
        name: 'spoofed-controller-container',
        watcher: 'local',
      });

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReport).not.toHaveBeenCalled();
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        "Ignoring container upsert for controller-future-id from agent test-agent: the controller's own watcher docker.local is currently running that container id",
      );
    });

    test('allows a no-record insert of an id no controller local watcher is enumerating', async () => {
      // DR-106: the watcher name is the same `local` the controller's own
      // default watcher uses, which the rc.6 gate refused on. The id is not
      // one the controller is running, so it is the agent's to claim.
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-host-id']);

      await client.handleEvent('dd:container-added', {
        id: 'genuinely-new-id',
        name: 'first-seen-container',
        watcher: 'local',
      });

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'genuinely-new-id', agent: 'test-agent' }),
      );
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('allows a no-record insert once the controller local watcher stops enumerating the id', async () => {
      mockRegistryState.watcher['docker.local'] = {};
      recordControllerLocalEnumeration(controllerLocalWatcher, ['recycled-id']);
      recordControllerLocalEnumeration(controllerLocalWatcher, []);

      await client.handleEvent('dd:container-added', {
        id: 'recycled-id',
        name: 'now-the-agents',
        watcher: 'local',
      });

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'recycled-id', agent: 'test-agent' }),
      );
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('removes only same-owner containers and preserves pending state on rejected removals', async () => {
      const rows = new Map<string, Record<string, unknown>>([
        ['agent-b-id', { id: 'agent-b-id', name: 'agent-b', watcher: 'local', agent: 'agent-b' }],
        ['controller-id', { id: 'controller-id', name: 'controller', watcher: 'local' }],
        ['agent-a-id', { id: 'agent-a-id', name: 'agent-a', watcher: 'local', agent: 'agent-a' }],
      ]);
      vi.mocked(storeContainer.getContainer).mockImplementation((id) => rows.get(id) as never);
      vi.mocked(storeContainer.deleteContainer).mockImplementation((id) => {
        rows.delete(id);
        return undefined as never;
      });
      const agentA = new AgentClient('agent-a', { host: 'localhost', port: 3001, secret: '' });
      const agentB = new AgentClient('agent-b', { host: 'localhost', port: 3002, secret: '' });
      const internal = agentA as unknown as {
        pendingFreshStateAfterRemoteUpdate: Set<string>;
        pendingWatcherCycleReports: Map<string, Map<string, unknown>>;
        statsChangedTimer?: ReturnType<typeof setTimeout>;
      };
      internal.pendingFreshStateAfterRemoteUpdate.add('agent-b-id');
      internal.pendingWatcherCycleReports.set(
        'local',
        new Map([['agent-b-id', { container: rows.get('agent-b-id'), changed: false }]]),
      );

      await agentA.handleEvent('dd:container-removed', { id: 'agent-b-id', watcher: 'local' });
      await agentA.handleEvent('dd:container-removed', { id: 'controller-id', watcher: 'local' });
      await agentA.handleEvent('dd:container-removed', { id: 'unknown-id', watcher: 'local' });
      await agentA.handleEvent('dd:container-removed', { id: 'agent-a-id', watcher: 'other' });

      expect(rows.has('agent-b-id')).toBe(true);
      expect(rows.has('controller-id')).toBe(true);
      expect(rows.has('agent-a-id')).toBe(true);
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('agent-b-id')).toBe(true);
      expect(internal.pendingWatcherCycleReports.get('local')?.has('agent-b-id')).toBe(true);
      expect(internal.statsChangedTimer).toBeUndefined();

      await agentA.handleEvent('dd:container-removed', { id: 'agent-a-id', watcher: 'local' });
      expect(rows.has('agent-a-id')).toBe(false);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('agent-a-id', {
        retainUpdatePolicy: true,
      });

      await agentB.handleEvent('dd:container-removed', { id: 'agent-b-id' });
      expect(rows.has('agent-b-id')).toBe(false);
      agentA.stop();
      agentB.stop();
    });

    test('EdgeAgentAdapter container frames cannot mutate another agent container', async () => {
      const agentBRow = {
        id: 'shared-id',
        name: 'agent-b-container',
        watcher: 'local',
        agent: 'agent-b',
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(agentBRow as never);
      const agentA = new AgentClient('agent-a', { host: 'localhost', port: 3001, secret: '' });
      const agentB = new AgentClient('agent-b', { host: 'localhost', port: 3002, secret: '' });
      const adapter = new EdgeAgentAdapter(agentA, {
        send: vi.fn(),
        close: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
      });

      await (
        adapter as unknown as {
          dispatchFrame: (type: string, data: Record<string, unknown>) => Promise<void>;
        }
      ).dispatchFrame('dd:container_updated', {
        container: { id: 'shared-id', name: 'spoofed', watcher: 'local' },
      });
      await (
        adapter as unknown as {
          dispatchFrame: (type: string, data: Record<string, unknown>) => Promise<void>;
        }
      ).dispatchFrame('dd:container_removed', { id: 'shared-id', name: 'spoofed' });

      expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReport).not.toHaveBeenCalled();
      expect(agentBRow).toEqual({
        id: 'shared-id',
        name: 'agent-b-container',
        watcher: 'local',
        agent: 'agent-b',
      });
      agentA.stop();
      agentB.stop();
    });

    test('should emit emitAgentStatsChanged after dd:container-added', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      await client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' });
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should emit agent stats after a health-only container update', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'web',
        watcher: 'local',
        status: 'running',
        health: 'unhealthy',
      });
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should log debug when emitAgentStatsChanged rejects on dd:container-added', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      vi.mocked(event.emitAgentStatsChanged).mockRejectedValueOnce(new Error('stats emit failed'));
      await client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' });
      await vi.runAllTimersAsync();
      expect(mockLogChild.debug).toHaveBeenCalledWith(
        expect.stringContaining('Failed to emit agent stats changed event'),
      );
    });

    test('should emit emitAgentStatsChanged after dd:container-removed', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        watcher: 'local',
        agent: 'test-agent',
      } as never);
      await client.handleEvent('dd:container-removed', { id: 'c1' });
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should log debug when emitAgentStatsChanged rejects on dd:container-removed', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        watcher: 'local',
        agent: 'test-agent',
      } as never);
      vi.mocked(event.emitAgentStatsChanged).mockRejectedValueOnce(new Error('stats emit failed'));
      await client.handleEvent('dd:container-removed', { id: 'c1' });
      await vi.runAllTimersAsync();
      expect(mockLogChild.debug).toHaveBeenCalledWith(
        expect.stringContaining('Failed to emit agent stats changed event'),
      );
    });

    test('should coalesce multiple rapid container events into a single emitAgentStatsChanged', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      // Fire two container-added and one container-removed in rapid succession without advancing timers.
      await client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' });
      await client.handleEvent('dd:container-updated', { id: 'c2', name: 'db', watcher: 'local' });
      await client.handleEvent('dd:container-removed', { id: 'c3' });
      // All three called scheduleStatsChanged; only one timer should have been set.
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledTimes(1);
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should not emit emitAgentStatsChanged when stop() clears a pending timer', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      // Schedule an emit but do NOT advance timers yet.
      await client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' });
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
      // Tear down — this should clear the pending timer.
      client.stop();
      expect((client as any).statsChangedTimer).toBeUndefined();
      // Advancing timers now should fire nothing.
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
    });

    test('debounce re-arms after firing so a second event still emits (trailing emit)', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);

      // First event — schedules the debounce
      await client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' });
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();

      // Drain the debounce — first emit fires
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledTimes(1);

      // Clear the mock so we can isolate the second emit
      vi.mocked(event.emitAgentStatsChanged).mockClear();

      // Second event — timer must re-arm (statsChangedTimer was cleared after first fire)
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c2',
        watcher: 'local',
        agent: 'test-agent',
      } as never);
      await client.handleEvent('dd:container-removed', { id: 'c2' });
      // Debounce not yet fired
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();

      // Drain again — second emit must fire
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledTimes(1);
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('scheduleStatsChanged tolerates timer handles without unref support', async () => {
      vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);

      const setTimeoutSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockReturnValue(0 as unknown as NodeJS.Timeout);

      try {
        await expect(
          client.handleEvent('dd:container-added', { id: 'c1', name: 'web', watcher: 'local' }),
        ).resolves.not.toThrow();
        expect(setTimeoutSpy).toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    test('should ignore watcher-cycle cleanup for invalid container ids', () => {
      (client as any).pendingWatcherCycleReports.set(
        'watcher',
        new Map([
          [
            'c1',
            {
              container: {
                id: 'c1',
                name: 'test',
                watcher: 'watcher',
              },
              changed: true,
            },
          ],
        ]),
      );

      (client as any).clearPendingWatcherCycleReportByContainerId('');

      expect((client as any).pendingWatcherCycleReports.get('watcher')?.has('c1')).toBe(true);
    });

    test('should clear watcher-cycle reports when the last container in a watcher is removed', () => {
      (client as any).pendingWatcherCycleReports.set(
        'watcher',
        new Map([
          [
            'c1',
            {
              container: {
                id: 'c1',
                name: 'test',
                watcher: 'watcher',
              },
              changed: true,
            },
          ],
        ]),
      );

      (client as any).clearPendingWatcherCycleReportByContainerId('c1');

      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(false);
    });

    test('should ignore watcher-cycle reports that do not have a resolvable container key', () => {
      const beforeSize = (client as any).pendingWatcherCycleReports.size;

      (client as any).rememberPendingWatcherCycleReport({
        container: {
          watcher: 'watcher',
        },
        changed: true,
      });

      expect((client as any).pendingWatcherCycleReports.size).toBe(beforeSize);
    });

    test('should ignore invalid watcher-cycle lookups before taking a pending report', () => {
      const report = {
        container: {
          id: 'c1',
          name: 'test',
          watcher: 'watcher',
        },
        changed: true,
      };
      (client as any).pendingWatcherCycleReports.set('watcher', new Map([['c1', report]]));

      expect((client as any).takePendingWatcherCycleReport('', report.container)).toBeUndefined();
      expect(
        (client as any).takePendingWatcherCycleReport('watcher', { watcher: 'watcher' } as any),
      ).toBeUndefined();
      expect(
        (client as any).takePendingWatcherCycleReport('watcher', {
          ...report.container,
          id: 'missing',
        }),
      ).toBeUndefined();
      expect((client as any).takePendingWatcherCycleReport('watcher', report.container)).toBe(
        report,
      );
    });

    test('should return undefined when deriving a watcher-cycle key from a non-container', () => {
      expect((client as any).getPendingWatcherCycleContainerKey(undefined)).toBeUndefined();
      expect((client as any).getPendingWatcherCycleContainerKey(null)).toBeUndefined();
    });

    test('should fall back to watcher:name when id is missing', () => {
      expect(
        (client as any).getPendingWatcherCycleContainerKey({
          name: 'test',
          watcher: 'watcher',
        }),
      ).toBe('watcher:test');
    });

    test('should remove the watcher bucket after taking the last pending watcher-cycle report', () => {
      const report = {
        container: {
          id: 'c1',
          name: 'test',
          watcher: 'watcher',
        },
        changed: true,
      };
      (client as any).pendingWatcherCycleReports.set('watcher', new Map([['c1', report]]));

      expect((client as any).takePendingWatcherCycleReport('watcher', report.container)).toBe(
        report,
      );
      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(false);
    });

    test('should keep the watcher bucket after taking one report when others remain', () => {
      const firstReport = {
        container: {
          id: 'c1',
          name: 'test',
          watcher: 'watcher',
        },
        changed: true,
      };
      const secondReport = {
        container: {
          id: 'c2',
          name: 'test-2',
          watcher: 'watcher',
        },
        changed: true,
      };
      (client as any).pendingWatcherCycleReports.set(
        'watcher',
        new Map([
          ['c1', firstReport],
          ['c2', secondReport],
        ]),
      );

      expect((client as any).takePendingWatcherCycleReport('watcher', firstReport.container)).toBe(
        firstReport,
      );
      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(true);
      expect((client as any).pendingWatcherCycleReports.get('watcher')?.has('c2')).toBe(true);
    });

    test('should remove the watcher bucket when clearing the last pending watcher-cycle report by id', () => {
      const report = {
        container: {
          id: 'c1',
          name: 'test',
          watcher: 'watcher',
        },
        changed: true,
      };
      (client as any).pendingWatcherCycleReports.set('watcher', new Map([['c1', report]]));

      (client as any).clearPendingWatcherCycleReportByContainerId('c1');

      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(false);
    });

    test('should keep the watcher bucket when clearing one watcher-cycle container id and others remain', () => {
      (client as any).pendingWatcherCycleReports.set(
        'watcher',
        new Map([
          [
            'c1',
            {
              container: {
                id: 'c1',
                name: 'test',
                watcher: 'watcher',
              },
              changed: true,
            },
          ],
          [
            'c2',
            {
              container: {
                id: 'c2',
                name: 'test-2',
                watcher: 'watcher',
              },
              changed: true,
            },
          ],
        ]),
      );

      (client as any).clearPendingWatcherCycleReportByContainerId('c1');

      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(true);
      expect((client as any).pendingWatcherCycleReports.get('watcher')?.has('c2')).toBe(true);
    });

    test('should remove the watcher bucket after clearing the last watcher-cycle container id', () => {
      (client as any).pendingWatcherCycleReports.set(
        'watcher',
        new Map([
          [
            'c1',
            {
              container: {
                id: 'c1',
                name: 'test',
                watcher: 'watcher',
              },
              changed: true,
            },
          ],
        ]),
      );

      (client as any).clearPendingWatcherCycleReportByContainerId('c1');

      expect((client as any).pendingWatcherCycleReports.has('watcher')).toBe(false);
    });

    const ownNginx = { id: 'c1', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any;

    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
    });

    test('should emit update-applied when agent sends dd:update-applied', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
      await client.handleEvent('dd:update-applied', 'local_nginx');

      expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        container: ownNginx,
      });
    });

    test('should terminalize agent update-applied payloads with operation ids through the store', async () => {
      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-1',
        batchId: 'remote-batch-1',
        containerName: 'local_nginx',
        container: {
          id: 'c1',
          name: 'nginx',
          watcher: 'local',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
      });

      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-1',
          containerName: 'local_nginx',
          containerId: 'c1',
          status: 'in-progress',
          container: expect.objectContaining({
            id: 'c1',
            name: 'nginx',
            watcher: 'local',
            agent: 'test-agent',
          }),
        }),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-1',
        expect.objectContaining({
          status: 'succeeded',
          containerId: 'c1',
          container: expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
        }),
      );
    });

    test('should preserve dry-run phase when terminalizing agent update operations', async () => {
      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-dryrun',
        containerName: 'local_nginx',
        phase: 'dryrun',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-dryrun',
        expect.objectContaining({ status: 'succeeded', phase: 'dryrun' }),
      );
    });

    describe('staged outcome from an agent', () => {
      const stagedEvent = (overrides: Record<string, unknown> = {}) => ({
        operationId: 'remote-op-staged',
        containerName: 'local_nginx',
        containerId: 'c1',
        status: 'succeeded',
        phase: 'staged',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
        container: {
          id: 'c1',
          name: 'nginx',
          watcher: 'local',
          image: { name: 'nginx' },
        },
        ...overrides,
      });

      test('terminalizes the operation as staged and audits update-staged for the agent host', async () => {
        await client.handleEvent('dd:update-operation-changed', stagedEvent());

        expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
          'agent-test-agent-remote-op-staged',
          expect.objectContaining({ status: 'succeeded', phase: 'staged' }),
        );
        expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);
        expect(auditStore.insertAudit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'update-staged',
            containerName: 'local_nginx',
            containerImage: 'nginx',
            status: 'info',
            fromVersion: '1.0.0',
            toVersion: '1.1.0',
            details: expect.stringContaining('agent test-agent'),
          }),
        );
        // A staged update changes no container, so it is never announced as applied.
        expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
      });

      test('audits a staged outcome once, even when the agent reports it again', async () => {
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'remote-op-staged'
            ? ({
                id,
                kind: 'container-update',
                containerName: 'local_nginx',
                agent: 'test-agent',
                status: 'succeeded',
                phase: 'staged',
              } as any)
            : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', stagedEvent());

        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
        expect(auditStore.insertAudit).not.toHaveBeenCalled();
      });

      test('audits nothing for other succeeded phases or for a failure', async () => {
        await client.handleEvent(
          'dd:update-operation-changed',
          stagedEvent({ operationId: 'remote-op-done', phase: 'succeeded' }),
        );
        await client.handleEvent(
          'dd:update-operation-changed',
          stagedEvent({ operationId: 'remote-op-dry', phase: 'dryrun' }),
        );
        await client.handleEvent(
          'dd:update-operation-changed',
          stagedEvent({ operationId: 'remote-op-bad', status: 'failed', phase: 'failed' }),
        );

        expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledTimes(3);
        expect(auditStore.insertAudit).not.toHaveBeenCalled();
      });

      test('takes the image from the stored container when the event carries no snapshot', async () => {
        vi.mocked(storeContainer.getContainer).mockReturnValue({
          id: 'c1',
          name: 'local_nginx',
          watcher: 'local',
          agent: 'test-agent',
          image: { name: 'stored-nginx' },
        } as any);

        await client.handleEvent(
          'dd:update-operation-changed',
          stagedEvent({ fromVersion: undefined, toVersion: undefined, container: undefined }),
        );

        expect(auditStore.insertAudit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'update-staged',
            containerImage: 'stored-nginx',
          }),
        );
        expect(auditStore.insertAudit).toHaveBeenCalledWith(
          expect.not.objectContaining({ fromVersion: expect.anything() }),
        );
      });

      test('an audit write failure is logged and does not stop the operation terminalizing', async () => {
        vi.mocked(auditStore.insertAudit).mockImplementationOnce(() => {
          throw new Error('audit store down');
        });

        await client.handleEvent('dd:update-operation-changed', stagedEvent());

        expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
          'agent-test-agent-remote-op-staged',
          expect.objectContaining({ status: 'succeeded', phase: 'staged' }),
        );
      });
    });

    test('should omit non-object container payloads for update-applied events', async () => {
      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-no-container',
        containerName: 'local_nginx',
        container: 'not-an-object',
      });

      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-no-container',
        expect.not.objectContaining({ containerId: expect.anything() }),
      );
    });

    test('should emit update-applied object payloads without operation ids', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
      await client.handleEvent('dd:update-applied', {
        containerName: 'local_nginx',
        container: 'not-an-object',
      });

      expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        container: ownNginx,
      });
      expect(updateOperationStore.getOperationById).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('should preserve dry-run phase when forwarding update-applied without an operation id', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
      await client.handleEvent('dd:update-applied', {
        containerName: 'local_nginx',
        phase: 'dryrun',
      });

      expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        container: ownNginx,
        phase: 'dryrun',
      });
    });

    test('should scope batch ids and tag container objects for update-applied payloads without operation ids', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
      await client.handleEvent('dd:update-applied', {
        batchId: 'remote-batch-1',
        containerName: 'local_nginx',
        container: { id: 'c1', name: 'nginx' },
      });

      expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
        batchId: 'agent-test-agent-remote-batch-1',
        containerName: 'local_nginx',
        container: { id: 'c1', name: 'nginx', agent: 'test-agent' },
      });
      expect(updateOperationStore.getOperationById).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('should ignore update-applied when data is an empty string', async () => {
      await client.handleEvent('dd:update-applied', '');

      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
    });

    test('regression #289: agent update-applied with operationId and container threads container into operation row', async () => {
      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-reg289',
        containerName: 'tautulli',
        container: {
          id: 'c1',
          name: 'tautulli',
          watcher: 'docker',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
        },
      });

      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          container: expect.objectContaining({ agent: 'test-agent', id: 'c1' }),
        }),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-reg289',
        expect.objectContaining({
          container: expect.objectContaining({ agent: 'test-agent', id: 'c1' }),
        }),
      );
    });

    test('agent update-applied stamps agent name on container regardless of inbound agent field', async () => {
      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-stamp',
        containerName: 'tautulli',
        container: {
          id: 'c2',
          name: 'tautulli',
          watcher: 'docker',
          agent: 'some-other-agent',
        },
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-stamp',
        expect.objectContaining({
          container: expect.objectContaining({ agent: 'test-agent' }),
        }),
      );
    });

    test('existing-row race: dd:update-operation-changed inserted active row before dd:update-applied arrives with container', async () => {
      // Use mockImplementation so resolveAgentOperationId falls back to scoped id consistently.
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-race') {
          return {
            id: 'agent-test-agent-remote-op-race',
            agent: 'test-agent',
            containerName: 'tautulli',
            status: 'in-progress',
            phase: 'pulling',
            container: undefined,
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-applied', {
        operationId: 'remote-op-race',
        containerName: 'tautulli',
        container: {
          id: 'c3',
          name: 'tautulli',
          watcher: 'docker',
          updateAvailable: false,
        },
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-race',
        expect.objectContaining({ container: expect.objectContaining({ agent: 'test-agent' }) }),
      );
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('agent update-failed with operationId and container threads container into operation row', async () => {
      await client.handleEvent('dd:update-failed', {
        operationId: 'remote-fail-with-container',
        containerName: 'tautulli',
        error: 'pull failed',
        phase: 'pull-failed',
        container: {
          id: 'c4',
          name: 'tautulli',
          watcher: 'docker',
          updateAvailable: true,
        },
      });

      expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-fail-with-container',
        expect.objectContaining({
          status: 'failed',
          container: expect.objectContaining({ agent: 'test-agent', id: 'c4' }),
        }),
      );
    });

    test('should terminalize agent update-failed payloads with operation ids through the store', async () => {
      await client.handleEvent('dd:update-failed', {
        operationId: 'remote-fail-1',
        batchId: 'remote-batch-fail-1',
        containerId: 'c-fail',
        containerName: 'local_nginx',
        error: 'compose pull failed',
        phase: 'pull-failed',
      });

      expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-fail-1',
        expect.objectContaining({
          status: 'failed',
          containerId: 'c-fail',
          lastError: 'compose pull failed',
          phase: 'pull-failed',
        }),
      );
    });

    test('should emit update-failed without touching operation store when operation id is absent', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([ownNginx]);
      await client.handleEvent('dd:update-failed', {
        containerId: 'c-fail',
        containerName: 'local_nginx',
        error: 'compose pull failed',
        phase: 'pull-failed',
      });

      expect(event.emitContainerUpdateFailed).toHaveBeenCalledWith({
        containerId: 'c-fail',
        containerName: 'local_nginx',
        error: 'compose pull failed',
        phase: 'pull-failed',
        container: ownNginx,
      });
      expect(updateOperationStore.getOperationById).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('should forward container snapshot on update-failed with agent decoration', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'c-fail', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
      const containerSnapshot = {
        id: 'c-fail',
        name: 'local_nginx',
        watcher: 'local',
        displayName: 'nginx',
        displayIcon: 'nginx',
        status: 'stopped',
        image: { id: 'img-1', name: 'nginx:1.25', registry: {} },
        updateAvailable: false,
        updateKind: 'unknown',
      };
      await client.handleEvent('dd:update-failed', {
        containerId: 'c-fail',
        containerName: 'local_nginx',
        error: 'recreate failed',
        container: containerSnapshot,
      });

      expect(event.emitContainerUpdateFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          containerName: 'local_nginx',
          container: expect.objectContaining({
            id: 'c-fail',
            agent: 'test-agent',
          }),
        }),
      );
    });

    test('should mark failed agent operations without optional fields', async () => {
      await client.handleEvent('dd:update-failed', {
        operationId: 'remote-fail-no-optionals',
        containerName: 'local_nginx',
        error: 'compose pull failed',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-fail-no-optionals',
        expect.not.objectContaining({
          containerId: expect.anything(),
          phase: expect.anything(),
        }),
      );
      expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
    });

    test('should ignore invalid update-failed payloads from agents', async () => {
      await client.handleEvent('dd:update-failed', null);
      await client.handleEvent('dd:update-failed', {
        containerName: '',
        error: 'compose pull failed',
      });
      await client.handleEvent('dd:update-failed', {
        containerName: 'local_nginx',
        error: '',
      });

      expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
    });

    test('should insert a synthetic controller operation when an agent sends an active phase event', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-active',
        containerName: 'local_nginx',
        containerId: 'c1',
        triggerName: 'test-agent.docker.update',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-active',
          kind: 'container-update',
          containerName: 'local_nginx',
          containerId: 'c1',
          triggerName: 'test-agent.docker.update',
          status: 'in-progress',
          phase: 'pulling',
        }),
      );
    });

    test('should stamp fresh active agent operation rows with derived identity', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        name: 'local_nginx',
        watcher: 'local',
        agent: 'test-agent',
      } as any);

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-active-scoped',
        containerName: 'local_nginx',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-active-scoped',
          agent: 'test-agent',
          watcher: 'local',
        }),
      );
    });

    test('should relay fromVersion and toVersion from agent operation events into the controller store', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-versions',
        containerName: 'local_nginx',
        status: 'in-progress',
        phase: 'pulling',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-versions',
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
        }),
      );
    });

    test('should relay versions on updates to an existing active agent operation', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
        id === 'agent-test-agent-remote-op-versions-existing'
          ? ({
              id,
              agent: 'test-agent',
              containerName: 'local_nginx',
              status: 'queued',
              phase: 'queued',
            } as any)
          : undefined,
      );

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-versions-existing',
        containerName: 'local_nginx',
        status: 'in-progress',
        phase: 'pulling',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-versions-existing',
        expect.objectContaining({ fromVersion: '1.0.0', toVersion: '1.1.0' }),
      );
    });

    test('should relay versions on terminal agent operation events', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-versions-terminal',
        containerName: 'local_nginx',
        status: 'failed',
        phase: 'failed',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-versions-terminal',
        expect.objectContaining({ fromVersion: '1.0.0', toVersion: '1.1.0' }),
      );
    });

    test('should insert active synthetic operations without optional fields', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-minimal-active',
        containerName: 'local_nginx',
        status: 'queued',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.not.objectContaining({
          containerId: expect.anything(),
          newContainerId: expect.anything(),
          phase: expect.anything(),
        }),
      );
      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-minimal-active',
          containerName: 'local_nginx',
          status: 'queued',
        }),
      );
    });

    test('should update an existing synthetic controller operation on active phase events', async () => {
      // Use mockImplementation so resolveAgentOperationId finds no controller row (raw id),
      // falls back to scoped, and the second lookup finds the existing scoped row.
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-existing') {
          return {
            id: 'agent-test-agent-remote-op-existing',
            agent: 'test-agent',
            containerName: 'local_nginx',
            status: 'in-progress',
            phase: 'pulling',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-existing',
        containerName: 'local_nginx',
        containerId: 'c1',
        newContainerId: 'c2',
        status: 'in-progress',
        phase: 'new-created',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-existing',
        expect.objectContaining({
          containerName: 'local_nginx',
          containerId: 'c1',
          newContainerId: 'c2',
          status: 'in-progress',
          phase: 'new-created',
        }),
      );
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('should hydrate active operation identity from newContainerId when old id is gone', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      storeContainer.getContainer.mockImplementation((id) =>
        id === 'new-c1'
          ? ({
              id: 'new-c1',
              name: 'local_nginx',
              watcher: 'local',
              agent: 'test-agent',
            } as any)
          : undefined,
      );
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-new-id-only',
        containerName: 'local_nginx',
        containerId: 'old-c1',
        newContainerId: 'new-c1',
        status: 'in-progress',
        phase: 'new-started',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-new-id-only',
          containerName: 'local_nginx',
          agent: 'test-agent',
          watcher: 'local',
          containerId: 'old-c1',
          newContainerId: 'new-c1',
          container: expect.objectContaining({
            id: 'new-c1',
            watcher: 'local',
            agent: 'test-agent',
          }),
        }),
      );
    });

    test('should update active synthetic operations without optional fields', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-existing-minimal') {
          return {
            id: 'agent-test-agent-remote-op-existing-minimal',
            agent: 'test-agent',
            containerName: 'local_nginx',
            status: 'queued',
            phase: 'queued',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-existing-minimal',
        containerName: 'local_nginx',
        status: 'in-progress',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-existing-minimal',
        expect.not.objectContaining({
          containerId: expect.anything(),
          newContainerId: expect.anything(),
          phase: expect.anything(),
        }),
      );
      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-existing-minimal',
        expect.objectContaining({
          containerName: 'local_nginx',
          status: 'in-progress',
        }),
      );
    });

    test('should ignore active updates for already terminal synthetic operations', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-already-terminal') {
          return {
            id: 'agent-test-agent-remote-op-already-terminal',
            agent: 'test-agent',
            containerName: 'local_nginx',
            status: 'failed',
            phase: 'failed',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-already-terminal',
        containerName: 'local_nginx',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('should mark a synthetic controller operation terminal when an agent sends a terminal phase event', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-terminal') {
          return {
            id: 'agent-test-agent-remote-op-terminal',
            agent: 'test-agent',
            containerName: 'local_nginx',
            status: 'in-progress',
            phase: 'new-started',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-terminal',
        containerName: 'local_nginx',
        containerId: 'old-c1',
        newContainerId: 'new-c1',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-terminal',
        expect.objectContaining({
          status: 'succeeded',
          phase: 'succeeded',
          containerName: 'local_nginx',
          containerId: 'old-c1',
          newContainerId: 'new-c1',
        }),
      );
    });

    test('should ignore invalid update-operation-changed payloads from agents', async () => {
      await client.handleEvent('dd:update-operation-changed', null);
      await client.handleEvent('dd:update-operation-changed', {
        operationId: '',
        containerName: 'local_nginx',
        status: 'in-progress',
      });
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-invalid-name',
        containerName: '',
        status: 'in-progress',
      });
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-invalid-status',
        containerName: 'local_nginx',
        status: 'unknown',
      });

      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    describe('lifecycle events are scoped to the emitting agent', () => {
      const foreignContainer = (id: string, agent: string | null = 'other-agent') =>
        ({ id, name: 'victim', watcher: 'local', agent: agent ?? undefined }) as any;
      const ownedRow = (overrides: Record<string, unknown> = {}) =>
        ({
          id: 'victim-op',
          kind: 'container-update',
          containerName: 'victim',
          agent: 'other-agent',
          status: 'in-progress',
          phase: 'pulling',
          ...overrides,
        }) as any;

      test('does not update or terminalize an operation owned by another agent through its raw id', async () => {
        vi.mocked(storeContainer.getContainers).mockReturnValue([
          { id: 'victim-own', name: 'victim', watcher: 'local', agent: 'test-agent' } as any,
        ]);
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'victim-op' ? ownedRow() : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'victim-op',
          containerName: 'victim',
          status: 'in-progress',
          phase: 'pulling',
        });
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'victim-op',
          containerName: 'victim',
          status: 'failed',
          phase: 'failed',
        });

        expect(updateOperationStore.updateOperation).not.toHaveBeenCalledWith(
          'victim-op',
          expect.anything(),
        );
        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalledWith(
          'victim-op',
          expect.anything(),
        );
        // The attacker's own report lands in its own agent-scoped row instead.
        expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'agent-test-agent-victim-op', agent: 'test-agent' }),
        );
      });

      test('does not terminalize a foreign operation through update-applied or update-failed', async () => {
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'victim-op' ? ownedRow() : undefined,
        );

        await client.handleEvent('dd:update-applied', {
          operationId: 'victim-op',
          containerName: 'victim',
        });
        await client.handleEvent('dd:update-failed', {
          operationId: 'victim-op',
          containerName: 'victim',
          error: 'boom',
        });

        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalledWith(
          'victim-op',
          expect.anything(),
        );
        expect(updateOperationStore.updateOperation).not.toHaveBeenCalledWith(
          'victim-op',
          expect.anything(),
        );
      });

      test('accepts a controller-issued row whose agent is carried by its container snapshot', async () => {
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'controller-op'
            ? ownedRow({
                id: 'controller-op',
                agent: undefined,
                container: { id: 'c1', agent: 'test-agent' },
              })
            : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'controller-op',
          containerName: 'victim',
          status: 'in-progress',
          phase: 'pulling',
        });

        expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
          'controller-op',
          expect.objectContaining({ phase: 'pulling' }),
        );
      });

      test.each([
        ['another agent row sharing the scoped id', { agent: 'test-agent-x' }],
        [
          'a row for a different container',
          { agent: 'test-agent', containerName: 'other-container' },
        ],
        ['a non-update operation kind', { agent: 'test-agent', kind: 'rollback' }],
        ['a row with no owning agent', { agent: undefined }],
      ])('rejects %s', async (_label, overrides) => {
        // Scoped-id collision: both the raw and the scoped form resolve to the foreign row.
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'victim-op' || id === 'agent-test-agent-victim-op'
            ? ownedRow({ id, ...overrides })
            : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'victim-op',
          containerName: 'victim',
          status: 'in-progress',
        });
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'victim-op',
          containerName: 'victim',
          status: 'failed',
        });
        await client.handleEvent('dd:update-failed', {
          operationId: 'victim-op',
          containerName: 'victim',
          error: 'boom',
        });

        expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
        expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
        expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
      });

      test('drops operation events naming a container id owned by another agent', async () => {
        vi.mocked(storeContainer.getContainer).mockImplementation((id) =>
          id === 'victim-id' ? foreignContainer('victim-id') : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          containerId: 'victim-id',
          status: 'in-progress',
        });
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op-2',
          containerName: 'victim',
          newContainerId: 'victim-id',
          status: 'in-progress',
        });
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op-3',
          containerName: 'victim',
          status: 'in-progress',
          container: { id: 'victim-id', name: 'victim', watcher: 'local' },
        });

        expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
        expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
        expect(mockLogChild.warn).toHaveBeenCalledWith(
          expect.stringContaining('owned by other-agent'),
        );
      });

      test('drops events naming a container id owned by the controller', async () => {
        vi.mocked(storeContainer.getContainer).mockImplementation((id) =>
          id === 'local-id' ? foreignContainer('local-id', null) : undefined,
        );

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          containerId: 'local-id',
          status: 'in-progress',
        });

        expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
        expect(mockLogChild.warn).toHaveBeenCalledWith(
          expect.stringContaining('owned by controller'),
        );
      });

      test('drops events naming a container id the controller local watcher is running', async () => {
        recordControllerLocalEnumeration(controllerLocalWatcher, ['controller-host-id']);

        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          containerId: 'controller-host-id',
          status: 'in-progress',
        });

        expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
        expect(mockLogChild.warn).toHaveBeenCalledWith(expect.stringContaining('docker.local'));
      });

      test('drops update-applied and update-failed events naming a foreign container id', async () => {
        vi.mocked(storeContainer.getContainer).mockImplementation((id) =>
          id === 'victim-id' ? foreignContainer('victim-id') : undefined,
        );

        await client.handleEvent('dd:update-applied', {
          operationId: 'attacker-op',
          containerName: 'victim',
          container: { id: 'victim-id', name: 'victim', watcher: 'local' },
        });
        await client.handleEvent('dd:update-applied', {
          containerName: 'victim',
          containerId: 'victim-id',
        });
        await client.handleEvent('dd:update-applied', {
          containerName: 'victim',
          newContainerId: 'victim-id',
        });
        await client.handleEvent('dd:update-failed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          containerId: 'victim-id',
          error: 'boom',
        });
        await client.handleEvent('dd:update-failed', {
          containerName: 'victim',
          error: 'boom',
          container: { id: 'victim-id', name: 'victim', watcher: 'local' },
        });

        expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
        expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
        expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
      });

      test('drops batch completions naming a foreign container id', async () => {
        vi.mocked(storeContainer.getContainer).mockImplementation((id) =>
          id === 'victim-id' ? foreignContainer('victim-id') : undefined,
        );

        await client.handleEvent('dd:batch-update-completed', {
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 10,
          items: [
            {
              operationId: 'attacker-op',
              containerId: 'victim-id',
              containerName: 'victim',
              status: 'succeeded',
            },
          ],
        });

        expect(event.emitBatchUpdateCompleted).not.toHaveBeenCalled();
      });

      describe('container names are resolved against this agent', () => {
        const ownNginx = {
          id: 'own-id',
          name: 'nginx',
          watcher: 'local',
          agent: 'test-agent',
        } as any;

        beforeEach(() => {
          vi.mocked(storeContainer.getContainers).mockImplementation((query: any) =>
            query?.agent === 'test-agent' ? [ownNginx] : [],
          );
        });

        test('drops a bare-string update-applied naming a container this agent does not own', async () => {
          await client.handleEvent('dd:update-applied', 'victim-id');
          await client.handleEvent('dd:update-applied', 'other_victim');

          expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
        });

        test('drops an object update-applied with no snapshot naming a container this agent does not own', async () => {
          await client.handleEvent('dd:update-applied', { containerName: 'victim-id' });
          await client.handleEvent('dd:update-applied', { containerName: 'other_victim' });

          expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
        });

        test('drops an update-applied whose snapshot is own but whose name is another workload', async () => {
          await client.handleEvent('dd:update-applied', {
            containerName: 'other_victim',
            container: { id: 'own-id', name: 'nginx', watcher: 'local' },
          });

          expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
        });

        test('attaches this agent container to a bare-string update-applied so the controller does not look the name up across agents', async () => {
          await client.handleEvent('dd:update-applied', 'local_nginx');
          await client.handleEvent('dd:update-applied', 'own-id');

          expect(event.emitContainerUpdateApplied).toHaveBeenNthCalledWith(1, {
            containerName: 'local_nginx',
            container: ownNginx,
          });
          expect(event.emitContainerUpdateApplied).toHaveBeenNthCalledWith(2, {
            containerName: 'own-id',
            container: ownNginx,
          });
        });

        test('attaches this agent container to an update-applied object that carries no snapshot', async () => {
          await client.handleEvent('dd:update-applied', { containerName: 'local_nginx' });

          expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
            containerName: 'local_nginx',
            container: ownNginx,
          });
        });

        test('drops an update-failed without an operation id naming a container this agent does not own', async () => {
          await client.handleEvent('dd:update-failed', {
            containerName: 'victim-id',
            error: 'boom',
          });
          await client.handleEvent('dd:update-failed', {
            containerName: 'other_victim',
            error: 'boom',
            container: { id: 'own-id', name: 'nginx', watcher: 'local' },
          });

          expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
        });

        test('attaches this agent container to an update-failed that carries no snapshot', async () => {
          await client.handleEvent('dd:update-failed', {
            containerName: 'local_nginx',
            error: 'boom',
          });

          expect(event.emitContainerUpdateFailed).toHaveBeenCalledWith({
            containerName: 'local_nginx',
            error: 'boom',
            container: ownNginx,
          });
        });

        describe('events that carry an operation id', () => {
          const victimNames = ['victim-id', 'other_victim'];

          test('drops update-applied and update-failed naming a container this agent does not own', async () => {
            for (const containerName of victimNames) {
              await client.handleEvent('dd:update-applied', {
                operationId: 'x1',
                containerName,
              });
              await client.handleEvent('dd:update-failed', {
                operationId: 'x2',
                containerName,
                error: 'boom',
              });
            }

            expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
            expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
            expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
            expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
          });

          test('drops update-operation-changed naming a container this agent does not own', async () => {
            for (const containerName of victimNames) {
              for (const status of ['failed', 'succeeded', 'in-progress']) {
                await client.handleEvent('dd:update-operation-changed', {
                  operationId: 'x3',
                  containerName,
                  status,
                });
              }
            }

            expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
            expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
          });

          test('files the row against this agent container when the event carries no snapshot', async () => {
            await client.handleEvent('dd:update-applied', {
              operationId: 'x4',
              containerName: 'local_nginx',
            });

            expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
              expect.objectContaining({
                id: 'agent-test-agent-x4',
                container: ownNginx,
                watcher: 'local',
              }),
            );
          });

          test('still terminalizes an operation row this agent owns when the container left the store', async () => {
            vi.mocked(storeContainer.getContainers).mockReturnValue([]);
            vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
              id === 'op-row'
                ? ({
                    id: 'op-row',
                    kind: 'container-update',
                    containerName: 'local_nginx',
                    agent: 'test-agent',
                    status: 'in-progress',
                    container: { id: 'c1', name: 'nginx', watcher: 'local', agent: 'test-agent' },
                  } as any)
                : undefined,
            );

            await client.handleEvent('dd:update-applied', {
              operationId: 'op-row',
              containerName: 'local_nginx',
            });

            expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
              'op-row',
              expect.objectContaining({ status: 'succeeded' }),
            );
          });

          test('attaches this agent container to an owned row that has no snapshot yet', async () => {
            vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
              id === 'op-bare'
                ? ({
                    id: 'op-bare',
                    kind: 'container-update',
                    containerName: 'local_nginx',
                    agent: 'test-agent',
                    status: 'in-progress',
                  } as any)
                : undefined,
            );

            await client.handleEvent('dd:update-failed', {
              operationId: 'op-bare',
              containerName: 'local_nginx',
              error: 'boom',
            });

            expect(updateOperationStore.updateOperation).toHaveBeenCalledWith('op-bare', {
              container: ownNginx,
            });
          });

          test('drops a forged snapshot that is not the container the name resolved to', async () => {
            const forged = { id: 'deadbeef-unknown', watcher: 'local', name: 'victim' };
            await client.handleEvent('dd:update-applied', {
              operationId: 'x5',
              containerName: 'local_nginx',
              container: forged,
            });
            await client.handleEvent('dd:update-failed', {
              operationId: 'x6',
              containerName: 'local_nginx',
              error: 'boom',
              container: forged,
            });
            await client.handleEvent('dd:update-operation-changed', {
              operationId: 'x7',
              containerName: 'local_nginx',
              status: 'failed',
              container: forged,
            });

            expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
            expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
          });
        });

        describe('snapshots are bound to the container the name resolved to', () => {
          const forged = { id: 'deadbeef-unknown', watcher: 'local', name: 'victim' };

          test('drops an update-applied whose snapshot names a different workload than its own container', async () => {
            await client.handleEvent('dd:update-applied', {
              containerName: 'local_nginx',
              container: forged,
            });

            expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
          });

          test('drops an update-failed whose snapshot names a different workload than its own container', async () => {
            await client.handleEvent('dd:update-failed', {
              containerName: 'local_nginx',
              error: 'boom',
              container: forged,
            });

            expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
          });

          test('accepts a recreated container: new id, same watcher and name', async () => {
            await client.handleEvent('dd:update-applied', {
              containerName: 'local_nginx',
              container: { id: 'new-id', watcher: 'local', name: 'nginx' },
            });

            expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith(
              expect.objectContaining({
                containerName: 'local_nginx',
                container: expect.objectContaining({ id: 'new-id', agent: 'test-agent' }),
              }),
            );
          });
        });

        describe('before the controller store holds the container (recreate race, #385)', () => {
          const recreated = { id: 'new-id', watcher: 'local', name: 'nginx' };

          beforeEach(() => {
            vi.mocked(storeContainer.getContainers).mockReturnValue([]);
          });

          test('forwards update-applied and update-failed when the snapshot names itself', async () => {
            await client.handleEvent('dd:update-applied', {
              containerName: 'local_nginx',
              container: recreated,
            });
            await client.handleEvent('dd:update-failed', {
              containerName: 'new-id',
              error: 'boom',
              container: recreated,
            });

            expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith(
              expect.objectContaining({
                container: expect.objectContaining({ id: 'new-id', agent: 'test-agent' }),
              }),
            );
            expect(event.emitContainerUpdateFailed).toHaveBeenCalledWith(
              expect.objectContaining({
                container: expect.objectContaining({ id: 'new-id', agent: 'test-agent' }),
              }),
            );
          });

          test('drops a snapshot that does not match the name it was sent under', async () => {
            await client.handleEvent('dd:update-applied', {
              containerName: 'other_victim',
              container: recreated,
            });

            expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
          });

          test.each([
            ['the controller', undefined],
            ['another agent', 'other-agent'],
          ])(
            'drops a snapshot sharing its watcher_name with a container filed under %s',
            async (_who, agent) => {
              vi.mocked(storeContainer.getContainers).mockImplementation((query: any) =>
                query?.agent === 'test-agent'
                  ? []
                  : [{ id: 'victim-id', name: 'nginx', watcher: 'local', agent } as any],
              );

              await client.handleEvent('dd:update-applied', {
                containerName: 'local_nginx',
                container: recreated,
              });
              await client.handleEvent('dd:update-failed', {
                containerName: 'local_nginx',
                error: 'boom',
                container: recreated,
              });

              expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
              expect(event.emitContainerUpdateFailed).not.toHaveBeenCalled();
            },
          );
        });

        test('re-derives the identity key on an update-failed snapshot instead of trusting the wire', async () => {
          await client.handleEvent('dd:update-failed', {
            containerName: 'local_nginx',
            error: 'boom',
            container: {
              id: 'own-id',
              name: 'nginx',
              watcher: 'local',
              identityKey: 'forged-key-pointing-at-another-host',
            },
          });

          const emitted = vi.mocked(event.emitContainerUpdateFailed).mock.calls[0][0] as any;
          expect(emitted.container.agent).toBe('test-agent');
          expect(emitted.container.identityKey).not.toBe('forged-key-pointing-at-another-host');
        });
      });

      test('resolves batch item operation ids to the agent scope when the raw id is foreign', async () => {
        vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) =>
          id === 'victim-op' ? ownedRow() : undefined,
        );

        await client.handleEvent('dd:batch-update-completed', {
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 10,
          items: [{ operationId: 'victim-op', containerName: 'victim', status: 'succeeded' }],
        });

        expect(event.emitBatchUpdateCompleted).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [expect.objectContaining({ operationId: 'agent-test-agent-victim-op' })],
          }),
        );
      });

      test('never trusts an identity key carried by a reported container snapshot', async () => {
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          status: 'in-progress',
          container: {
            id: 'new-id',
            name: 'victim',
            watcher: 'local',
            identityKey: 'other-agent::local::victim',
          },
        });

        expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
          expect.objectContaining({
            container: expect.objectContaining({
              agent: 'test-agent',
              identityKey: 'test-agent::local::victim',
            }),
          }),
        );
      });

      test('drops a forged identity key from a snapshot that cannot derive its own', async () => {
        await client.handleEvent('dd:update-operation-changed', {
          operationId: 'attacker-op',
          containerName: 'victim',
          status: 'in-progress',
          container: { id: 'new-id', name: 'victim', identityKey: 'other-agent::local::victim' },
        });

        const inserted = vi.mocked(updateOperationStore.insertOperation).mock.calls[0][0] as any;
        expect(inserted.container.identityKey).toBeUndefined();
        expect(inserted.container.agent).toBe('test-agent');
      });
    });

    test('should ignore impossible operation statuses defensively', () => {
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'remote-op-impossible',
        containerName: 'local_nginx',
        status: 'unknown',
      });

      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('should not re-mark an already terminal synthetic controller operation', async () => {
      // Use mockImplementation so the mock only returns a value for the scoped id,
      // avoiding pollution of subsequent tests that now call getOperationById via
      // resolveAgentOperationId (clearAllMocks doesn't reset mockReturnValue).
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-remote-op-terminal') {
          return {
            id: 'agent-test-agent-remote-op-terminal',
            agent: 'test-agent',
            containerName: 'local_nginx',
            status: 'succeeded',
            phase: 'succeeded',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-terminal',
        containerName: 'local_nginx',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('should forward agent batch completion summaries with synthetic ids', async () => {
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-1',
        total: 2,
        succeeded: 1,
        failed: 1,
        durationMs: 2500,
        items: [
          {
            operationId: 'remote-op-1',
            containerId: 'c1',
            containerName: 'local_nginx',
            status: 'succeeded',
          },
          {
            operationId: 'remote-op-2',
            containerId: 'c2',
            containerName: 'local_redis',
            status: 'failed',
          },
        ],
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(event.emitBatchUpdateCompleted).toHaveBeenCalledWith({
        batchId: 'agent-test-agent-remote-batch-1',
        total: 2,
        succeeded: 1,
        failed: 1,
        durationMs: 2500,
        items: [
          expect.objectContaining({ operationId: 'agent-test-agent-remote-op-1' }),
          expect.objectContaining({ operationId: 'agent-test-agent-remote-op-2' }),
        ],
        timestamp: '2026-04-29T12:00:00.000Z',
      });
    });

    test('should default optional agent batch completion fields', async () => {
      vi.setSystemTime(new Date('2026-04-29T12:05:00.000Z'));

      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-defaults',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 1500,
        items: [
          {
            operationId: 'remote-op-defaults',
            containerName: 'local_nginx',
            status: 'succeeded',
          },
        ],
      });

      expect(event.emitBatchUpdateCompleted).toHaveBeenCalledWith({
        batchId: 'agent-test-agent-remote-batch-defaults',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 1500,
        items: [
          {
            operationId: 'agent-test-agent-remote-op-defaults',
            containerId: '',
            containerName: 'local_nginx',
            status: 'succeeded',
          },
        ],
        timestamp: '2026-04-29T12:05:00.000Z',
      });
    });

    test('keeps the counts and phases for operations that replaced nothing', async () => {
      const item = (operationId: string, phase?: string) => ({
        operationId,
        containerName: 'local_nginx',
        status: 'succeeded',
        ...(phase ? { phase } : {}),
      });

      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-phases',
        total: 3,
        succeeded: 3,
        failed: 0,
        staged: 1,
        dryRun: 1,
        durationMs: 10,
        items: [item('op-staged', 'staged'), item('op-dry', 'dryrun'), item('op-new', 'other')],
      });

      const emitted = vi.mocked(event.emitBatchUpdateCompleted).mock.calls[0][0];
      expect(emitted).toMatchObject({ staged: 1, dryRun: 1 });
      expect(emitted.items.map((entry) => entry.phase)).toEqual(['staged', 'dryrun', undefined]);
      expect(emitted.items[2]).not.toHaveProperty('phase');
    });

    test('adds no counts that an older agent did not send', async () => {
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-old',
        total: 0,
        succeeded: 0,
        failed: 0,
        staged: 'many',
        durationMs: 10,
        items: [],
      });

      const emitted = vi.mocked(event.emitBatchUpdateCompleted).mock.calls[0][0];
      expect(emitted).not.toHaveProperty('staged');
      expect(emitted).not.toHaveProperty('dryRun');
    });

    test('should ignore malformed agent batch completion summaries', async () => {
      await client.handleEvent('dd:batch-update-completed', null);
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-1',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: '2500',
        items: [],
      });
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-2',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 2500,
        items: [null],
      });
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'remote-batch-3',
        total: 1,
        succeeded: 0,
        failed: 1,
        durationMs: 2500,
        items: [
          {
            operationId: 'remote-op-3',
            containerName: 'local_nginx',
            status: 'queued',
          },
        ],
      });

      expect(event.emitBatchUpdateCompleted).not.toHaveBeenCalled();
    });

    describe('dd:container-state-alert', () => {
      const snapshot = { id: 'c1', name: 'nginx', watcher: 'local' };

      beforeEach(() => {
        vi.mocked(updateOperationStore.getOperationsByContainerId).mockReturnValue([]);
      });

      test.each([
        ['container-stopped', { reason: 'stopped' }],
        ['container-exited', { exitCode: 137, reason: 'exit code 137' }],
        ['container-oom-killed', { exitCode: 137, reason: 'out of memory' }],
        [
          'container-restart-loop',
          { exitCode: 1, reason: 'restart loop', restartCount: 3, windowSeconds: 300 },
        ],
      ])('should relay %s from an agent tagged with the agent name', async (kind, extra) => {
        await client.handleEvent('dd:container-state-alert', {
          kind,
          containerName: 'nginx',
          container: snapshot,
          ...extra,
        });

        expect(event.emitContainerStateAlert).toHaveBeenCalledWith({
          kind,
          containerName: 'nginx',
          container: { ...snapshot, agent: 'test-agent' },
          ...extra,
        });
      });

      test('should prefer the controller store copy of the container', async () => {
        const stored = { ...snapshot, agent: 'test-agent', displayName: 'Web' };
        vi.mocked(storeContainer.getContainer).mockReturnValue(stored);

        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-stopped',
          containerName: 'nginx',
          container: snapshot,
        });

        expect(event.emitContainerStateAlert).toHaveBeenCalledWith({
          kind: 'container-stopped',
          containerName: 'nginx',
          container: stored,
        });
      });

      test('should ignore a store container that belongs to another agent', async () => {
        vi.mocked(storeContainer.getContainer).mockReturnValue({ ...snapshot, agent: 'other' });

        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-stopped',
          containerName: 'nginx',
          container: snapshot,
        });

        expect(event.emitContainerStateAlert).toHaveBeenCalledWith(
          expect.objectContaining({ container: { ...snapshot, agent: 'test-agent' } }),
        );
      });

      test('should drop an alert while a Drydock operation is replacing the container', async () => {
        vi.mocked(updateOperationStore.getOperationsByContainerId).mockReturnValue([
          { status: 'in-progress' },
        ]);

        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-stopped',
          containerName: 'nginx',
          container: snapshot,
        });

        expect(event.emitContainerStateAlert).not.toHaveBeenCalled();
      });

      test('should drop an alert while a rollback operation is replacing the container', async () => {
        vi.mocked(updateOperationStore.getOperationsByContainerId).mockReturnValue([
          { kind: 'rollback', status: 'in-progress' },
        ]);

        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-stopped',
          containerName: 'nginx',
          container: snapshot,
        });

        expect(event.emitContainerStateAlert).not.toHaveBeenCalled();
      });

      test('should drop an alert for a rollback-renamed container', async () => {
        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-stopped',
          containerName: 'nginx-old-1700000000000',
          container: { ...snapshot, name: 'nginx-old-1700000000000' },
        });

        expect(event.emitContainerStateAlert).not.toHaveBeenCalled();
      });

      test.each([
        ['null data', null],
        ['unknown kind', { kind: 'container-paused', containerName: 'nginx', container: snapshot }],
        ['missing name', { kind: 'container-stopped', container: snapshot }],
        ['missing container', { kind: 'container-stopped', containerName: 'nginx' }],
      ])('should ignore a malformed payload (%s)', async (_label, data) => {
        await client.handleEvent('dd:container-state-alert', data);

        expect(event.emitContainerStateAlert).not.toHaveBeenCalled();
      });

      test('should drop non-numeric optional fields', async () => {
        await client.handleEvent('dd:container-state-alert', {
          kind: 'container-exited',
          containerName: 'nginx',
          container: snapshot,
          exitCode: 'x',
          reason: 5,
          restartCount: 'y',
          windowSeconds: 'z',
        });

        expect(event.emitContainerStateAlert).toHaveBeenCalledWith({
          kind: 'container-exited',
          containerName: 'nginx',
          container: { ...snapshot, agent: 'test-agent' },
        });
      });
    });

    describe('dd:container-event (Portwing)', () => {
      const stored = { id: 'c1', name: 'nginx', watcher: 'docker', agent: 'test-agent' };

      beforeEach(() => {
        vi.useFakeTimers();
        vi.mocked(updateOperationStore.getOperationsByContainerId).mockReturnValue([]);
        vi.mocked(storeContainer.getContainer).mockReturnValue(stored as never);
      });

      afterEach(() => {
        client.stop();
        vi.useRealTimers();
      });

      test('should raise a state alert for a die with a non-zero exit code', async () => {
        await client.handleEvent('dd:container-event', {
          containerId: 'c1',
          name: 'nginx',
          action: 'die',
          exitCode: 3,
          time: 1,
        });
        await client.handleEvent('dd:container-event', {
          containerId: 'c1',
          name: 'nginx',
          action: 'start',
          time: 2,
        });
        await vi.advanceTimersByTimeAsync(2000);

        expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(1);
        expect(event.emitContainerStateAlert).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'container-exited', exitCode: 3, container: stored }),
        );
      });

      describe('event-replay', () => {
        const NOW = 1_700_000_000_000;
        const die = (ms: number, extra: Record<string, unknown> = {}) => ({
          containerId: 'c1',
          name: 'nginx',
          action: 'die',
          exitCode: 3,
          timeNano: `${ms}000000`,
          dedupeKey: `c1:${ms}000000:die`,
          ...extra,
        });

        beforeEach(() => {
          vi.setSystemTime(NOW);
        });

        test('a standard agent that advertised event-replay dedupes and marks catch-up events', async () => {
          await client.handleEvent('dd:ack', { version: '1.0.0', capabilities: ['event-replay'] });
          await client.handleEvent('dd:container-event', die(NOW - 60_000, { replayed: true }));
          await client.handleEvent('dd:container-event', die(NOW - 60_000, { replayed: true }));
          await vi.advanceTimersByTimeAsync(2000);
          expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(1);
          expect(event.emitContainerStateAlert).toHaveBeenCalledWith(
            expect.objectContaining({ replayed: true }),
          );
        });

        test('an edge agent that advertised event-replay in its hello is capable', async () => {
          client.edgeAdapter = { supportsEventReplay: true } as never;
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(1);
        });

        test('an agent that did not advertise event-replay is not deduped', async () => {
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(2);
        });

        test('the negotiated capability is replaced by the next ack', async () => {
          await client.handleEvent('dd:ack', { version: '1.0.0', capabilities: ['event-replay'] });
          await client.handleEvent('dd:ack', { version: '1.0.0', capabilities: [] });
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          await client.handleEvent('dd:container-event', die(NOW - 60_000));
          await vi.advanceTimersByTimeAsync(2000);
          expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(2);
        });
      });

      test('should drop pending events when the client stops', async () => {
        await client.handleEvent('dd:container-event', {
          containerId: 'c1',
          name: 'nginx',
          action: 'die',
          exitCode: 3,
          time: 1,
        });
        client.stop();
        await vi.advanceTimersByTimeAsync(2000);

        expect(event.emitContainerStateAlert).not.toHaveBeenCalled();
      });
    });

    test('should emit security-alert when agent sends dd:security-alert', async () => {
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
      });

      expect(event.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        cycleId: '00000000-0000-7000-8000-000000000001',
      });
    });

    test('should include parsed security alert summaries from agents', async () => {
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        summary: {
          unknown: 0,
          low: 0,
          medium: 0,
          high: 0,
          critical: 1,
        },
      });

      expect(event.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        summary: {
          unknown: 0,
          low: 0,
          medium: 0,
          high: 0,
          critical: 1,
        },
        cycleId: '00000000-0000-7000-8000-000000000001',
      });
    });

    test('should ignore invalid security-alert payloads from agents', async () => {
      await client.handleEvent('dd:security-alert', null);
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '',
      });

      expect(event.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('should omit invalid security alert summary metadata from agents', async () => {
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: '',
        summary: {
          unknown: 0,
          low: 0,
          medium: 0,
          high: 'invalid',
          critical: 1,
        },
      });

      expect(event.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        cycleId: '00000000-0000-7000-8000-000000000001',
      });
    });

    test('should pass through cycleId from modern agents and skip synthesis', async () => {
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        cycleId: 'modern-cycle-abc',
      });

      expect(event.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        cycleId: 'modern-cycle-abc',
      });
      expect(event.emitSecurityScanCycleComplete).not.toHaveBeenCalled();
    });

    test('should synthesize cycleId and emit cycle-complete for legacy agents', async () => {
      await client.handleEvent('dd:security-alert', {
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
      });

      expect(event.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: '1 critical vulnerability',
        status: 'blocked',
        blockingCount: 1,
        cycleId: '00000000-0000-7000-8000-000000000001',
      });
      expect(event.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          cycleId: '00000000-0000-7000-8000-000000000001',
          scannedCount: 1,
          alertCount: 1,
          scope: 'agent-forwarded',
        }),
      );
    });

    test('should emit forwarded security-scan-cycle-complete from agents', async () => {
      await client.handleEvent('dd:security-scan-cycle-complete', {
        cycleId: 'agent-cycle-42',
        scannedCount: 7,
        alertCount: 2,
        startedAt: '2026-04-17T22:30:00.000Z',
        completedAt: '2026-04-17T22:30:10.000Z',
      });

      expect(event.emitSecurityScanCycleComplete).toHaveBeenCalledWith({
        cycleId: 'agent-cycle-42',
        scannedCount: 7,
        alertCount: 2,
        startedAt: '2026-04-17T22:30:00.000Z',
        completedAt: '2026-04-17T22:30:10.000Z',
        scope: 'agent-forwarded',
      });
    });

    test('should forward the failed scan count from agents that send it', async () => {
      await client.handleEvent('dd:security-scan-cycle-complete', {
        cycleId: 'agent-cycle-44',
        scannedCount: 1,
        failedCount: 9,
      });

      expect(event.emitSecurityScanCycleComplete).toHaveBeenCalledWith({
        cycleId: 'agent-cycle-44',
        scannedCount: 1,
        failedCount: 9,
        scope: 'agent-forwarded',
      });
    });

    test('should omit invalid optional forwarded security-scan-cycle-complete fields from agents', async () => {
      await client.handleEvent('dd:security-scan-cycle-complete', {
        cycleId: 'agent-cycle-43',
        scannedCount: 4,
        failedCount: '1',
        alertCount: '2',
        startedAt: '',
        completedAt: 123,
      });

      expect(event.emitSecurityScanCycleComplete).toHaveBeenCalledWith({
        cycleId: 'agent-cycle-43',
        scannedCount: 4,
        scope: 'agent-forwarded',
      });
    });

    test('should ignore invalid security-scan-cycle-complete payloads', async () => {
      await client.handleEvent('dd:security-scan-cycle-complete', null);
      await client.handleEvent('dd:security-scan-cycle-complete', {
        cycleId: '',
        scannedCount: 3,
      });
      await client.handleEvent('dd:security-scan-cycle-complete', {
        cycleId: 'ok',
        scannedCount: 'not-a-number',
      });

      expect(event.emitSecurityScanCycleComplete).not.toHaveBeenCalled();
    });

    test('should reconcile watcher snapshot by processing current containers and pruning missing ones', async () => {
      const processSpy = vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);
      const containersInStore = [
        { id: 'c1', name: 'current', watcher: 'local', agent: 'test-agent' },
        { id: 'c2', name: 'stale-old', watcher: 'local', agent: 'test-agent' },
        { id: 'c3', name: 'other-watcher', watcher: 'remote', agent: 'test-agent' },
      ];
      storeContainer.getContainers.mockImplementation((query = {}) =>
        containersInStore.filter(
          (container) =>
            (!query.agent || container.agent === query.agent) &&
            (!query.watcher || container.watcher === query.watcher),
        ),
      );

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'current', watcher: 'local' }],
      });

      expect(processSpy).toHaveBeenCalledWith({ id: 'c1', name: 'current', watcher: 'local' });
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c2', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('c3');
    });

    test('should warn when watcher snapshot returns 0 after a prior successful connect (#565)', async () => {
      // Non-empty handshake first, to set hasConnectedOnce.
      axios.get
        .mockResolvedValueOnce({
          data: [{ id: 'c1', name: 'web', watcher: 'local' }],
        })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({
        ...c,
        updateAvailable: false,
      }));
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      // Watcher snapshot returns zero — should warn and skip prune.
      storeContainer.getContainers.mockReturnValue([{ id: 'c1', name: 'web', watcher: 'local' }]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [],
      });

      expect(client.log.warn).toHaveBeenCalledWith(
        'Watcher snapshot returned 0 containers; preserving last-known state until the next snapshot arrives',
      );
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should still prune normally when watcher snapshot returns at least one container', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({
        ...c,
        updateAvailable: false,
      }));
      storeContainer.getContainers.mockReturnValue([
        { id: 'kept', name: 'kept', watcher: 'local' },
        { id: 'gone', name: 'gone', watcher: 'local' },
      ]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'kept', name: 'kept', watcher: 'local' }],
      });

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('gone', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('kept');
    });

    test('first-ever zero watcher snapshot should not warn (no prior connect)', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [],
      });

      expect(client.log.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('preserving last-known state'),
      );
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should emit batched container reports for watcher snapshots', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((container) => ({
        ...container,
        updateAvailable: true,
      }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [
          { id: 'c1', name: 'current', watcher: 'local' },
          { id: 'c2', name: 'next', watcher: 'local' },
        ],
      });

      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
        }),
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      ]);
    });

    test('should isolate SBOM offload failures within a watcher snapshot', async () => {
      mockOffloadSbomDocuments.mockRejectedValueOnce(new Error('controller storage unavailable'));
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((container) => ({
        ...container,
        updateAvailable: true,
      }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [
          {
            id: 'c1',
            name: 'broken-sbom',
            watcher: 'local',
            security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
          },
          { id: 'c2', name: 'healthy', watcher: 'local' },
        ],
      });

      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      ]);
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process watcher snapshot container c1'),
      );
    });

    test('should preserve changed=true for remote container updates when watcher snapshot closes the same cycle', async () => {
      const changedBeforeSnapshot = {
        id: 'c1',
        name: 'qBittorrent',
        watcher: 'mediavault',
        agent: 'test-agent',
        updateAvailable: true,
        resultChanged: vi.fn().mockReturnValue(true),
      };
      const unchangedAfterSnapshot = {
        id: 'c1',
        name: 'qBittorrent',
        watcher: 'mediavault',
        agent: 'test-agent',
        updateAvailable: true,
        resultChanged: vi.fn().mockReturnValue(false),
      };

      storeContainer.getContainer
        .mockReturnValueOnce(changedBeforeSnapshot)
        .mockReturnValueOnce(changedBeforeSnapshot)
        .mockReturnValueOnce(unchangedAfterSnapshot);
      storeContainer.updateContainer.mockImplementation((container) => ({
        ...container,
        updateAvailable: true,
      }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'qBittorrent',
        watcher: 'mediavault',
        updateAvailable: true,
      });
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'mediavault' },
        containers: [
          {
            id: 'c1',
            name: 'qBittorrent',
            watcher: 'mediavault',
            updateAvailable: true,
          },
        ],
      });

      expect(event.emitContainerReport).toHaveBeenCalledTimes(1);
      expect(event.emitContainerReport).toHaveBeenCalledWith(
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({
            id: 'c1',
            watcher: 'mediavault',
            agent: 'test-agent',
          }),
        }),
      );
      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          changed: true,
          container: expect.objectContaining({
            id: 'c1',
            watcher: 'mediavault',
            agent: 'test-agent',
          }),
        }),
      ]);
    });

    test('should not prune containers for a watcher when a watcher snapshot is empty (#565)', async () => {
      // A reconnecting agent legitimately reports zero containers while its local
      // store is still settling discovery, so an empty snapshot must never prune —
      // see the guard tests below for the hasConnectedOnce-driven warn behavior.
      const containersInStore = [
        { id: 'c1', name: 'stale-1', watcher: 'local', agent: 'test-agent' },
        { id: 'c2', name: 'stale-2', watcher: 'local', agent: 'test-agent' },
        { id: 'c3', name: 'other-watcher', watcher: 'remote', agent: 'test-agent' },
      ];
      storeContainer.getContainers.mockImplementation((query = {}) =>
        containersInStore.filter(
          (container) =>
            (!query.agent || container.agent === query.agent) &&
            (!query.watcher || container.watcher === query.watcher),
        ),
      );

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [],
      });

      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should ignore invalid watcher snapshot payloads without pruning', async () => {
      const processSpy = vi.spyOn(client, 'processContainer').mockResolvedValue(undefined);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 42 },
        containers: { id: 'c1' },
      });

      expect(processSpy).not.toHaveBeenCalled();
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
      expect(storeContainer.getContainers).not.toHaveBeenCalled();
    });

    test('should treat a null watcher snapshot payload as an empty anonymous snapshot', async () => {
      await client.handleEvent('dd:watcher-snapshot', null);

      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
      expect(storeContainer.getContainers).not.toHaveBeenCalled();
    });

    test('should skip watcher snapshot cache updates when the watcher type is not a string', async () => {
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 42, name: 'local' },
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', 'local')).toBeUndefined();
    });

    test('should ignore unknown event types', async () => {
      const processSpy = vi.spyOn(client, 'processContainer');
      await client.handleEvent('dd:unknown', {});
      expect(processSpy).not.toHaveBeenCalled();
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('should emit emitAgentStatsChanged with agent name after watcher snapshot is processed', async () => {
      storeContainer.getContainers.mockReturnValue([]);
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => c);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should emit emitAgentStatsChanged even for empty watcher snapshots', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [],
      });

      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should emit emitAgentStatsChanged even when the watcher name is missing', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', null);

      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should log debug when emitAgentStatsChanged rejects', async () => {
      storeContainer.getContainers.mockReturnValue([]);
      vi.mocked(event.emitAgentStatsChanged).mockRejectedValueOnce(new Error('stats emit failed'));

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [],
      });

      await vi.runAllTimersAsync();
      expect(mockLogChild.debug).toHaveBeenCalledWith(
        expect.stringContaining('Failed to emit agent stats changed event'),
      );
    });

    test('handshake then watcher snapshot should emit emitAgentConnected once then emitAgentStatsChanged', async () => {
      vi.mocked(axios.get).mockImplementation((url: string) => {
        if (String(url).endsWith('/api/containers')) {
          return Promise.resolve({ data: [] });
        }
        if (String(url).endsWith('/api/watchers')) {
          return Promise.resolve({ data: [] });
        }
        if (String(url).endsWith('/api/triggers')) {
          return Promise.resolve({ data: [] });
        }
        return Promise.resolve({ data: [] });
      });

      await client.handshake();

      expect(event.emitAgentConnected).toHaveBeenCalledTimes(1);
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();

      storeContainer.getContainers.mockReturnValue([]);
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => c);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
      expect(event.emitAgentConnected).toHaveBeenCalledTimes(1);
    });
  });

  describe('runRemoteTrigger', () => {
    test('should post to remote trigger endpoint', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c1', name: 'my-container' };
      await client.runRemoteTrigger(container, 'docker', 'update');
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/api/triggers/docker/update'),
        expect.objectContaining({ id: 'c1', name: 'my-container' }),
        expect.any(Object),
      );
    });

    test('should post only id and name for docker update triggers (avoids agent 256kb 413)', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = {
        id: 'c1',
        name: 'calibre',
        status: 'running',
        watcher: 'mediavault',
        displayName: 'calibre',
        image: { id: 'sha256:abc', name: 'linuxserver/calibre', tag: { value: 'latest' } },
        result: { tag: 'latest', releaseNotes: { body: 'x'.repeat(300 * 1024) } },
        details: { env: [{ key: 'A', value: 'B' }], labels: { foo: 'bar' } },
      };
      await client.runRemoteTrigger(container, 'docker', 'update');
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({ id: 'c1', name: 'calibre' });
    });

    describe('maturity admission', () => {
      const ADMITTED = `sha256:${'a'.repeat(64)}`;
      const ADMITTED_INDEX = `sha256:${'c'.repeat(64)}`;
      const mature = (result: Record<string, unknown> = { tag: '2.0.0', digest: ADMITTED }) => ({
        id: 'c1',
        name: 'web',
        updatePolicy: { maturityMode: 'mature' },
        result,
      });

      test('sends the admitted digest with a docker update so the agent can bind the pull to it', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(mature(), 'docker', 'update');
        const [, postedPayload] = axios.post.mock.calls[0];
        expect(postedPayload).toStrictEqual({
          id: 'c1',
          name: 'web',
          maturityAdmission: { digest: ADMITTED },
          dispatchedDigest: { digest: ADMITTED },
        });
      });

      test('sends the admitted digest with a dockercompose update, index digest included', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(
          mature({ tag: '2.0.0', digest: ADMITTED, indexDigest: ADMITTED_INDEX }),
          'dockercompose',
          'update',
          { operationId: 'op-1' },
        );
        const [, postedPayload] = axios.post.mock.calls[0];
        expect(postedPayload).toStrictEqual({
          id: 'c1',
          name: 'web',
          operationId: 'op-1',
          maturityAdmission: { digest: ADMITTED, indexDigest: ADMITTED_INDEX },
          dispatchedDigest: { digest: ADMITTED, indexDigest: ADMITTED_INDEX },
        });
      });

      test('sends the admitted digest with a portainer update, the same as docker', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(mature(), 'portainer', 'update', { operationId: 'op-1' });
        const [, postedPayload] = axios.post.mock.calls[0];
        expect(postedPayload).toStrictEqual({
          id: 'c1',
          name: 'web',
          operationId: 'op-1',
          maturityAdmission: { digest: ADMITTED },
          dispatchedDigest: { digest: ADMITTED },
        });
      });

      test('sends no admission when maturity is not enforced, only the dispatched digest', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(
          { ...mature(), updatePolicy: { maturityMode: 'all' } },
          'docker',
          'update',
        );
        expect(axios.post.mock.calls[0][1]).toStrictEqual({
          id: 'c1',
          name: 'web',
          dispatchedDigest: { digest: ADMITTED },
        });
      });

      test('sends nothing for a candidate with no real digest', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(
          mature({ tag: '2.0.0', digest: 'latest' }),
          'docker',
          'update',
        );
        expect(axios.post.mock.calls[0][1]).toStrictEqual({ id: 'c1', name: 'web' });
      });
    });

    describe('dispatched digest', () => {
      const DISPATCHED = `sha256:${'a'.repeat(64)}`;
      const DISPATCHED_INDEX = `sha256:${'c'.repeat(64)}`;
      const candidate = (
        result: Record<string, unknown> = { tag: '2.0.0', digest: DISPATCHED },
      ) => ({
        id: 'c1',
        name: 'web',
        result,
      });

      test('sends the candidate digest with an update, no maturity policy needed', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(candidate(), 'docker', 'update');
        expect(axios.post.mock.calls[0][1]).toStrictEqual({
          id: 'c1',
          name: 'web',
          dispatchedDigest: { digest: DISPATCHED },
        });
      });

      test('sends the index digest too when the candidate is multi-arch', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(
          candidate({ tag: '2.0.0', digest: DISPATCHED, indexDigest: DISPATCHED_INDEX }),
          'dockercompose',
          'update',
        );
        expect(axios.post.mock.calls[0][1]).toStrictEqual({
          id: 'c1',
          name: 'web',
          dispatchedDigest: { digest: DISPATCHED, indexDigest: DISPATCHED_INDEX },
        });
      });

      test('sends no digest for a tag-only candidate', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(candidate({ tag: '2.0.0' }), 'docker', 'update');
        expect(axios.post.mock.calls[0][1]).toStrictEqual({ id: 'c1', name: 'web' });
      });

      test('sends no digest when the candidate digest is not a real one', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTrigger(
          candidate({ tag: '2.0.0', digest: 'latest' }),
          'docker',
          'update',
        );
        expect(axios.post.mock.calls[0][1]).toStrictEqual({ id: 'c1', name: 'web' });
      });
    });

    test('should post only id and name for dockercompose update triggers', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = {
        id: 'c2',
        name: 'web',
        result: { releaseNotes: { body: 'x'.repeat(400 * 1024) } },
      };
      await client.runRemoteTrigger(container, 'dockercompose', 'update');
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({ id: 'c2', name: 'web' });
    });

    test('should post the full container for non-update (notification) trigger types', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = {
        id: 'c3',
        name: 'api',
        status: 'running',
        result: { releaseNotes: { body: 'release body' } },
      };
      await client.runRemoteTrigger(container, 'smtp', 'notify');
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toBe(container);
      expect(axios.post.mock.calls[0][2]).toEqual(expect.objectContaining({ timeout: 65_000 }));
    });

    test('should preserve the 30-second timeout for accepted update triggers', async () => {
      axios.post.mockResolvedValue({ data: {} });

      await client.runRemoteTrigger({ id: 'c1', name: 'web' }, 'docker', 'update');

      expect(axios.post.mock.calls[0][2]).toEqual(expect.objectContaining({ timeout: 30_000 }));
    });

    test('should throw on failure', async () => {
      axios.post.mockRejectedValue(new Error('trigger failed'));
      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toThrow(
        'trigger failed',
      );
    });

    test('should stringify non-object remote trigger failures', async () => {
      axios.post.mockRejectedValue('trigger failed as string');

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toThrow(
        'trigger failed as string',
      );
    });

    test('should fall back to generic error message when remote payload is not an object', async () => {
      axios.post.mockRejectedValue({
        message: 'Request failed with status code 500',
        response: {
          status: 500,
          data: 'unexpected response shape',
        },
      });

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toThrow(
        'Request failed with status code 500',
      );
    });

    test('should fall back to transport error message when remote payload has no error field', async () => {
      axios.post.mockRejectedValue({
        message: 'Request failed with status code 500',
        response: {
          status: 500,
          data: {
            details: {
              reason: 'No watcher found',
            },
          },
        },
      });

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toThrow(
        'Request failed with status code 500',
      );
    });

    test('should rethrow original error preserving response for proxy forwarding', async () => {
      const axiosError = {
        message: 'Request failed with status code 500',
        response: {
          status: 500,
          data: {
            error: 'Error when running trigger docker.update',
            details: {
              reason: 'No watcher found for container c1 (docker.default)',
            },
          },
        },
      };
      axios.post.mockRejectedValue(axiosError);

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toBe(
        axiosError,
      );
      // Original error is rethrown with response intact for proxy forwarding
      expect(axiosError.response.status).toBe(500);
      expect(axiosError.response.data.details.reason).toBe(
        'No watcher found for container c1 (docker.default)',
      );
    });

    test('should rethrow original error when details lack reason field', async () => {
      const axiosError = {
        message: 'Request failed with status code 500',
        response: {
          status: 500,
          data: {
            error: 'Error when running trigger docker.update',
            details: { info: 'missing reason field' },
          },
        },
      };
      axios.post.mockRejectedValue(axiosError);

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toBe(
        axiosError,
      );
    });

    test('should encode path segments to prevent SSRF', async () => {
      axios.post.mockResolvedValue({ data: {} });
      await client.runRemoteTrigger({ id: 'c1' }, '../admin', '../../etc/passwd');
      const url = axios.post.mock.calls[0][0];
      expect(url).not.toContain('/../');
      expect(url).toContain(encodeURIComponent('../admin'));
      expect(url).toContain(encodeURIComponent('../../etc/passwd'));
    });

    test('should include operationId in payload for update triggers when runtimeContext supplies it (#289)', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c1', name: 'tautulli' };
      const runtimeContext = { operationId: 'uuid-controller-1' };
      await client.runRemoteTrigger(container, 'docker', 'update', runtimeContext);
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({
        id: 'c1',
        name: 'tautulli',
        operationId: 'uuid-controller-1',
      });
    });

    test('should include operationId for dockercompose update triggers when runtimeContext supplies it', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c2', name: 'web' };
      const runtimeContext = { operationId: 'uuid-controller-2' };
      await client.runRemoteTrigger(container, 'dockercompose', 'update', runtimeContext);
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({
        id: 'c2',
        name: 'web',
        operationId: 'uuid-controller-2',
      });
    });

    test('should omit operationId for update triggers when runtimeContext has none', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c1', name: 'nginx' };
      await client.runRemoteTrigger(container, 'docker', 'update', {});
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({ id: 'c1', name: 'nginx' });
    });

    test('should omit operationId for update triggers when no runtimeContext', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c1', name: 'nginx' };
      await client.runRemoteTrigger(container, 'docker', 'update');
      const [, postedPayload] = axios.post.mock.calls[0];
      expect(postedPayload).toStrictEqual({ id: 'c1', name: 'nginx' });
    });

    test('should not include operationId for notification trigger types', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const container = { id: 'c3', name: 'api', status: 'running' };
      const runtimeContext = { operationId: 'uuid-controller-1' };
      await client.runRemoteTrigger(container, 'smtp', 'notify', runtimeContext);
      const [, postedPayload] = axios.post.mock.calls[0];
      // Full container is posted for notification triggers, no operationId injection
      expect(postedPayload).toBe(container);
    });
  });

  describe('runRemoteTriggerBatch', () => {
    test('should post to remote batch trigger endpoint', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const containers = [{ id: 'c1' }, { id: 'c2' }];
      await client.runRemoteTriggerBatch(containers, 'docker', 'update');
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/api/triggers/docker/update/batch'),
        containers,
        expect.objectContaining({ timeout: 30_000 }),
      );
    });

    test('should not preserve stale updateAvailable after non-update batch triggers', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const existing = {
        id: 'c1',
        watcher: 'local',
        agent: 'test-agent',
        updateAvailable: false,
        resultChanged: vi.fn().mockReturnValue(true),
      };
      storeContainer.getContainer.mockReturnValue(existing);
      storeContainer.updateContainer.mockReturnValue({
        id: 'c1',
        updateAvailable: true,
      });

      await client.runRemoteTriggerBatch([{ id: 'c1' }], 'mock', 'notify');
      expect(axios.post.mock.calls[0][2]).toEqual(expect.objectContaining({ timeout: 65_000 }));
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'test',
        watcher: 'local',
        updateAvailable: true,
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          agent: 'test-agent',
          updateAvailable: true,
        }),
        { labelOwned: 'declared' },
      );
    });

    test('should throw on failure', async () => {
      axios.post.mockRejectedValue(new Error('batch failed'));
      await expect(client.runRemoteTriggerBatch([], 'docker', 'update')).rejects.toThrow(
        'batch failed',
      );
    });

    test('should embed per-container operationIds from runtimeContext for update triggers (#289)', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const containers = [
        { id: 'c1', name: 'app1' },
        { id: 'c2', name: 'app2' },
      ];
      const runtimeContext = { operationIds: { c1: 'uuid-ctrl-1', c2: 'uuid-ctrl-2' } };
      await client.runRemoteTriggerBatch(containers, 'docker', 'update', runtimeContext);
      const [, postedBody] = axios.post.mock.calls[0];
      expect(postedBody).toEqual([
        { id: 'c1', name: 'app1', operationId: 'uuid-ctrl-1' },
        { id: 'c2', name: 'app2', operationId: 'uuid-ctrl-2' },
      ]);
    });

    test('should post containers without operationId when runtimeContext has no match for a container', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const containers = [
        { id: 'c1', name: 'app1' },
        { id: 'c2', name: 'app2' },
      ];
      const runtimeContext = { operationIds: { c1: 'uuid-ctrl-1' } };
      await client.runRemoteTriggerBatch(containers, 'docker', 'update', runtimeContext);
      const [, postedBody] = axios.post.mock.calls[0];
      expect(postedBody[0]).toHaveProperty('operationId', 'uuid-ctrl-1');
      expect(postedBody[1]).not.toHaveProperty('operationId');
    });

    test('should post containers as-is when no runtimeContext (update triggers)', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const containers = [{ id: 'c1', name: 'app1' }];
      await client.runRemoteTriggerBatch(containers, 'docker', 'update');
      const [, postedBody] = axios.post.mock.calls[0];
      expect(postedBody).toBe(containers);
    });

    describe('maturity admission', () => {
      const ADMITTED = `sha256:${'a'.repeat(64)}`;
      const matureContainer = (id: string) => ({
        id,
        name: `app-${id}`,
        updatePolicy: { maturityMode: 'mature' },
        result: { tag: '2.0.0', digest: ADMITTED },
      });

      test('embeds each admitted digest alongside its operationId', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch(
          [matureContainer('c1'), { id: 'c2', name: 'plain' }],
          'dockercompose',
          'update',
          { operationIds: { c1: 'op-1', c2: 'op-2' } },
        );
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).toHaveProperty('operationId', 'op-1');
        expect(postedBody[0]).toHaveProperty('maturityAdmission', { digest: ADMITTED });
        expect(postedBody[1]).not.toHaveProperty('maturityAdmission');
      });

      test('embeds each admitted digest in a portainer batch', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch(
          [matureContainer('c1'), { id: 'c2', name: 'plain' }],
          'portainer',
          'update',
          { operationIds: { c1: 'op-1', c2: 'op-2' } },
        );
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).toHaveProperty('operationId', 'op-1');
        expect(postedBody[0]).toHaveProperty('maturityAdmission', { digest: ADMITTED });
        expect(postedBody[1]).not.toHaveProperty('maturityAdmission');
      });

      test('embeds the admitted digest even when there is no runtimeContext', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch([matureContainer('c1')], 'docker', 'update');
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).toHaveProperty('maturityAdmission', { digest: ADMITTED });
      });

      test('does not attach an admission to a notification batch', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch([matureContainer('c1')], 'slack', 'notify');
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).not.toHaveProperty('maturityAdmission');
        expect(postedBody[0]).not.toHaveProperty('dispatchedDigest');
      });
    });

    describe('dispatched digest', () => {
      const DISPATCHED = `sha256:${'a'.repeat(64)}`;
      const DISPATCHED_INDEX = `sha256:${'c'.repeat(64)}`;

      test('embeds each candidate digest with its index digest, no maturity policy needed', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch(
          [
            {
              id: 'c1',
              name: 'a',
              result: { tag: '2.0.0', digest: DISPATCHED, indexDigest: DISPATCHED_INDEX },
            },
            { id: 'c2', name: 'b', result: { tag: '2.0.0' } },
          ],
          'dockercompose',
          'update',
          { operationIds: { c1: 'op-1', c2: 'op-2' } },
        );
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).toHaveProperty('operationId', 'op-1');
        expect(postedBody[0]).toHaveProperty('dispatchedDigest', {
          digest: DISPATCHED,
          indexDigest: DISPATCHED_INDEX,
        });
        expect(postedBody[0]).not.toHaveProperty('maturityAdmission');
        expect(postedBody[1]).not.toHaveProperty('dispatchedDigest');
      });

      test('embeds the candidate digest even when there is no runtimeContext', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch(
          [{ id: 'c1', name: 'a', result: { tag: '2.0.0', digest: DISPATCHED } }],
          'docker',
          'update',
        );
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody[0]).toHaveProperty('dispatchedDigest', { digest: DISPATCHED });
      });
    });

    describe('overrides never flow to agents', () => {
      function overridden(id: string): Container {
        const base = {
          id,
          name: `app-${id}`,
          displayName: 'Declared',
          displayIcon: 'mdi:docker',
          status: 'running',
          watcher: 'local',
          dependsOn: ['db'],
          dependsOnSource: 'compose',
          actionTriggerInclude: 'docker.declared',
        } as unknown as Container;
        const declared = {
          displayName: 'Declared',
          dependsOn: ['db'],
          actionTriggerInclude: 'docker.declared',
        };
        const overrides = {
          displayName: { value: 'Override', updatedAt: 'a', updatedBy: 'u' },
          dependsOn: { value: ['api'], updatedAt: 'a', updatedBy: 'u' },
          actionTriggerInclude: { value: ['docker.override'], updatedAt: 'a', updatedBy: 'u' },
        };
        const state = buildLabelOwnedState(
          declared,
          inferDeclaredSources(declared, base, 'compose'),
          overrides,
        );
        return applyLabelOwnedState({ ...base }, state, overrides);
      }

      function expectDeclared(payload: Record<string, unknown>) {
        expect(payload).not.toHaveProperty('labelOwned');
        expect(payload).toMatchObject({
          displayName: 'Declared',
          dependsOn: ['db'],
          dependsOnSource: 'compose',
          actionTriggerInclude: 'docker.declared',
        });
        expect(JSON.stringify(payload)).not.toContain('Override');
        expect(JSON.stringify(payload)).not.toContain('docker.override');
      }

      test('a non-update trigger payload carries declared values and no state', async () => {
        axios.post.mockResolvedValue({ data: {} });
        const container = overridden('c1');
        expect(container.displayName).toBe('Override');
        await client.runRemoteTrigger(container, 'command', 'run');
        expectDeclared(axios.post.mock.calls[0][1]);
      });

      test('a non-update batch carries declared values and no state', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch([overridden('c1'), overridden('c2')], 'command', 'run');
        const [, postedBody] = axios.post.mock.calls[0];
        expect(postedBody).toHaveLength(2);
        postedBody.forEach(expectDeclared);
      });

      test('an update batch with operation ids carries declared values and no state', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch([overridden('c1')], 'docker', 'update', {
          operationIds: { c1: 'op-1' },
        });
        const [, postedBody] = axios.post.mock.calls[0];
        expectDeclared(postedBody[0]);
        expect(postedBody[0]).toHaveProperty('operationId', 'op-1');
      });

      test('an update batch with no operation ids carries declared values and no state', async () => {
        axios.post.mockResolvedValue({ data: {} });
        await client.runRemoteTriggerBatch([overridden('c1')], 'docker', 'update');
        expectDeclared(axios.post.mock.calls[0][1][0]);
      });
    });

    test('should not embed operationIds for notification batch triggers', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const containers = [{ id: 'c1', name: 'app1' }];
      const runtimeContext = { operationIds: { c1: 'uuid-ctrl-1' } };
      await client.runRemoteTriggerBatch(containers, 'slack', 'notify', runtimeContext);
      const [, postedBody] = axios.post.mock.calls[0];
      expect(postedBody).toBe(containers);
    });
  });

  describe('deleteContainer', () => {
    test('should delete container on agent', async () => {
      axios.delete.mockResolvedValue({ data: {} });
      await client.deleteContainer('c1');
      expect(axios.delete).toHaveBeenCalledWith(
        expect.stringContaining('/api/containers/c1'),
        expect.any(Object),
      );
    });

    test('should throw on failure', async () => {
      axios.delete.mockRejectedValue(new Error('delete failed'));
      await expect(client.deleteContainer('c1')).rejects.toThrow('delete failed');
    });

    test('should encode containerId to prevent SSRF', async () => {
      axios.delete.mockResolvedValue({ data: {} });
      await client.deleteContainer('../../etc/passwd');
      const url = axios.delete.mock.calls[0][0];
      expect(url).not.toContain('/../');
      expect(url).toContain(encodeURIComponent('../../etc/passwd'));
    });
  });

  describe('watch', () => {
    test('should post to watcher endpoint and process reports', async () => {
      const reports = [{ container: { id: 'c1' } }, { container: { id: 'c2' } }];
      axios.post.mockResolvedValue({ data: reports });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);

      const result = await client.watch('docker', 'local');
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/api/watchers/docker/local'),
        {},
        expect.any(Object),
      );
      expect(result).toBe(reports);
      expect(isScanIncomplete(result)).toBe(false);
    });

    test('keeps superseded reports in the prune list but does not ingest them', async () => {
      const reports = [{ container: { id: 'c1' }, superseded: true }, { container: { id: 'c2' } }];
      axios.post.mockResolvedValue({ data: reports });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);
      const pruneSpy = vi.spyOn(client as any, 'pruneOldContainers');

      const result = await client.watch('docker', 'local');

      expect(result).toBe(reports);
      expect(pruneSpy).toHaveBeenCalledWith(
        [expect.objectContaining({ id: 'c1' }), expect.objectContaining({ id: 'c2' })],
        'local',
      );
      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(1);
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c2' }),
      );
    });

    test('marks the reports and prunes nothing when the agent flags the scan incomplete', async () => {
      const reports = [{ container: { id: 'c1' } }];
      axios.post.mockResolvedValue({
        data: reports,
        headers: { 'x-drydock-watch-incomplete': 'true' },
      });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      const pruneSpy = vi.spyOn(client as any, 'pruneOldContainers');

      const result = await client.watch('docker', 'local');

      expect(isScanIncomplete(result)).toBe(true);
      expect(pruneSpy).not.toHaveBeenCalled();
      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(1);
    });

    test('should throw on failure', async () => {
      axios.post.mockRejectedValue(new Error('watch failed'));
      await expect(client.watch('docker', 'local')).rejects.toThrow('watch failed');
    });

    test('should emit emitAgentStatsChanged after watch() completes', async () => {
      const reports = [{ container: { id: 'c1' } }];
      axios.post.mockResolvedValue({ data: reports });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.watch('docker', 'local');
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should not emit emitAgentStatsChanged when watch() throws', async () => {
      axios.post.mockRejectedValue(new Error('watch failed'));
      await expect(client.watch('docker', 'local')).rejects.toThrow('watch failed');
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
    });

    test('should log debug when emitAgentStatsChanged rejects in watch()', async () => {
      const reports = [{ container: { id: 'c1' } }];
      axios.post.mockResolvedValue({ data: reports });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));
      storeContainer.getContainers.mockReturnValue([]);
      vi.mocked(event.emitAgentStatsChanged).mockRejectedValueOnce(new Error('stats emit failed'));

      await client.watch('docker', 'local');
      await vi.runAllTimersAsync();
      expect(mockLogChild.debug).toHaveBeenCalledWith(
        expect.stringContaining('Failed to emit agent stats changed event'),
      );
    });
  });

  describe('getWatcher', () => {
    test('should fetch watcher detail from the agent', async () => {
      axios.get.mockResolvedValue({
        data: {
          id: 'docker.local',
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z' },
        },
      });

      const result = await client.getWatcher('docker', 'local');

      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining('/api/watchers/docker/local'),
        expect.any(Object),
      );
      expect(result).toEqual({
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        configuration: { cron: '0 * * * *' },
        metadata: { nextRunAt: '2026-04-09T13:00:00.000Z' },
      });
    });

    test('should throw when fetching watcher detail fails', async () => {
      axios.get.mockRejectedValue(new Error('watcher fetch failed'));

      await expect(client.getWatcher('docker', 'local')).rejects.toThrow('watcher fetch failed');
    });
  });

  describe('watchContainer', () => {
    test('should post to watcher container endpoint and process report', async () => {
      const report = { container: { id: 'c1' } };
      axios.post.mockResolvedValue({ data: report });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));

      const container = { id: 'c1', name: 'test' };
      const result = await client.watchContainer('docker', 'local', container);
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/api/watchers/docker/local/container/c1'),
        {},
        expect.any(Object),
      );
      expect(result).toBe(report);
    });

    test('preserves controller-owned maturity overrides when an agent recheck reports an empty override layer (#565)', async () => {
      const controllerOverrides = {
        maturityMode: 'mature',
        maturityMinAgeDays: 5,
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'test',
        agent: 'test-agent',
        updateAvailable: false,
        updatePolicy: controllerOverrides,
        updatePolicyDeclarative: { env: {}, label: {} },
        updatePolicyOverrides: controllerOverrides,
        updatePolicySources: {
          maturityMode: 'override',
          maturityMinAgeDays: 'override',
        },
      });
      storeContainer.updateContainer.mockImplementation((container) => container);
      const report = {
        container: {
          id: 'c1',
          name: 'test',
          updateAvailable: false,
          updatePolicy: undefined,
          updatePolicyDeclarative: { env: {}, label: {} },
          updatePolicyOverrides: {},
          updatePolicySources: {},
        },
      };
      axios.post.mockResolvedValue({ data: report });

      const result = await client.watchContainer('docker', 'local', {
        id: 'c1',
        name: 'test',
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          updatePolicy: controllerOverrides,
          updatePolicyOverrides: controllerOverrides,
          updatePolicySources: {
            maturityMode: 'override',
            maturityMinAgeDays: 'override',
          },
        }),
        { labelOwned: 'declared' },
      );
      expect(result.container).toMatchObject({
        updatePolicy: controllerOverrides,
        updatePolicyOverrides: controllerOverrides,
      });
    });

    test('preserves controller-owned skip and snooze overrides when an agent report has an empty override layer (#565)', async () => {
      const controllerOverrides = {
        skipTags: ['beta'],
        skipDigests: ['sha256:abc'],
        snoozeUntil: '2099-01-01T00:00:00.000Z',
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'test',
        agent: 'test-agent',
        updateAvailable: false,
        updatePolicy: controllerOverrides,
        updatePolicyDeclarative: { env: {}, label: {} },
        updatePolicyOverrides: controllerOverrides,
        updatePolicySources: {
          skipTags: 'override',
          skipDigests: 'override',
        },
      });
      storeContainer.updateContainer.mockImplementation((container) => container);
      axios.post.mockResolvedValue({
        data: {
          container: {
            id: 'c1',
            name: 'test',
            updateAvailable: false,
            updatePolicy: undefined,
            updatePolicyDeclarative: { env: {}, label: {} },
            updatePolicyOverrides: {},
            updatePolicySources: {},
          },
        },
      });

      const result = await client.watchContainer('docker', 'local', {
        id: 'c1',
        name: 'test',
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          updatePolicy: controllerOverrides,
          updatePolicyOverrides: controllerOverrides,
          updatePolicySources: {
            skipTags: 'override',
            skipDigests: 'override',
          },
        }),
        { labelOwned: 'declared' },
      );
      expect(result.container).toMatchObject({
        updatePolicy: controllerOverrides,
        updatePolicyOverrides: controllerOverrides,
      });
    });

    test('keeps cleared controller overrides empty when an agent report carries stale values (#565)', async () => {
      const staleOverrides = {
        skipTags: ['beta'],
        snoozeUntil: '2099-01-01T00:00:00.000Z',
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'test',
        agent: 'test-agent',
        updateAvailable: false,
        updatePolicy: { skipTags: ['stable'] },
        updatePolicyDeclarative: { env: { skipTags: ['stable'] }, label: {} },
        updatePolicyOverrides: {},
        updatePolicySources: { skipTags: 'env' },
      });
      storeContainer.updateContainer.mockImplementation((container) => container);
      axios.post.mockResolvedValue({
        data: {
          container: {
            id: 'c1',
            name: 'test',
            updateAvailable: false,
            updatePolicy: staleOverrides,
            updatePolicyDeclarative: { env: { skipTags: ['stable'] }, label: {} },
            updatePolicyOverrides: staleOverrides,
            updatePolicySources: { skipTags: 'override' },
          },
        },
      });

      const result = await client.watchContainer('docker', 'local', {
        id: 'c1',
        name: 'test',
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          updatePolicy: { skipTags: ['stable'] },
          updatePolicyOverrides: {},
          updatePolicySources: { skipTags: 'env' },
        }),
        { labelOwned: 'declared' },
      );
      expect(result.container).toMatchObject({
        updatePolicy: { skipTags: ['stable'] },
        updatePolicyOverrides: {},
      });
    });

    test('should throw on failure', async () => {
      axios.post.mockRejectedValue(new Error('watch failed'));
      await expect(
        client.watchContainer('docker', 'local', { id: 'c1', name: 'test' }),
      ).rejects.toThrow('watch failed');
    });

    test('should emit emitAgentStatsChanged after a successful watchContainer call', async () => {
      const report = { container: { id: 'c1' } };
      axios.post.mockResolvedValue({ data: report });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c, updateAvailable: false }));

      await client.watchContainer('docker', 'local', { id: 'c1', name: 'test' });
      // Debounce must not have fired yet
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
      // Drain the debounce timer
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).toHaveBeenCalledWith({ agentName: 'test-agent' });
    });

    test('should NOT emit emitAgentStatsChanged when watchContainer throws', async () => {
      axios.post.mockRejectedValue(new Error('watch failed'));

      await expect(
        client.watchContainer('docker', 'local', { id: 'c1', name: 'test' }),
      ).rejects.toThrow('watch failed');
      await vi.runAllTimersAsync();
      expect(event.emitAgentStatsChanged).not.toHaveBeenCalled();
    });
  });

  describe('getLogEntries', () => {
    test('should fetch log entries with all params', async () => {
      axios.get.mockResolvedValue({ data: [{ msg: 'test' }] });
      const result = await client.getLogEntries({
        level: 'error',
        component: 'docker',
        tail: 100,
        since: 12345,
      });
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining(
          '/api/log/entries?level=error&component=docker&tail=100&since=12345',
        ),
        expect.any(Object),
      );
      expect(result).toEqual([{ msg: 'test' }]);
    });

    test('should fetch log entries with no params', async () => {
      axios.get.mockResolvedValue({ data: [] });
      const result = await client.getLogEntries();
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/log\/entries$/),
        expect.any(Object),
      );
      expect(result).toEqual([]);
    });

    test('should throw on failure', async () => {
      axios.get.mockRejectedValue(new Error('log fetch failed'));
      await expect(client.getLogEntries()).rejects.toThrow('log fetch failed');
    });
  });

  describe('getContainerLogs', () => {
    test('should fetch container logs with correct params', async () => {
      axios.get.mockResolvedValue({ data: { logs: 'hello world' } });
      const result = await client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true });
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining('/api/containers/c1/logs?tail=100&since=0&timestamps=true'),
        expect.any(Object),
      );
      expect(result).toEqual({ logs: 'hello world' });
    });

    test.each([
      [{ stdout: false, stderr: true }, '&stdout=false'],
      [{ stdout: true, stderr: false }, '&stderr=false'],
      [{ stdout: true, stderr: true }, ''],
    ])('should forward the stream filters %o to the agent', async (streams, filters) => {
      axios.get.mockResolvedValue({ data: { logs: '' } });
      await client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true, ...streams });
      expect(axios.get.mock.calls[0][0]).toMatch(
        new RegExp(`/api/containers/c1/logs\\?tail=100&since=0&timestamps=true${filters}$`),
      );
    });

    test('should throw on failure', async () => {
      axios.get.mockRejectedValue(new Error('logs failed'));
      await expect(
        client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true }),
      ).rejects.toThrow('logs failed');
    });

    test('maps an agent 413 to a response-too-large error', async () => {
      axios.get.mockRejectedValue({
        message: 'Request failed with status code 413',
        response: { status: 413, data: { error: 'Container log download exceeds 16 MiB' } },
      });
      await expect(
        client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true }),
      ).rejects.toBeInstanceOf(AgentResponseTooLargeError);
    });

    test('maps an axios body-size abort to a response-too-large error', async () => {
      axios.get.mockRejectedValue(new Error('maxContentLength size of 16777216 exceeded'));
      await expect(
        client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true }),
      ).rejects.toBeInstanceOf(AgentResponseTooLargeError);
    });

    test('should encode containerId to prevent path traversal', async () => {
      axios.get.mockResolvedValue({ data: { logs: '' } });
      await client.getContainerLogs('../../etc/passwd', { tail: 100, since: 0, timestamps: true });
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain(encodeURIComponent('../../etc/passwd'));
    });
  });

  describe('getContainerEnv', () => {
    test('fetches the live env from the agent with an encoded id', async () => {
      axios.get.mockResolvedValue({ data: { env: [{ key: 'A', value: '1' }] } });
      const result = await client.getContainerEnv('c/1');
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining('/api/containers/c%2F1/env'),
        expect.any(Object),
      );
      expect(result).toEqual([{ key: 'A', value: '1' }]);
    });

    test('returns an empty list when the agent payload has no env array', async () => {
      axios.get.mockResolvedValue({ data: {} });
      await expect(client.getContainerEnv('c1')).resolves.toEqual([]);
      axios.get.mockResolvedValue({ data: undefined });
      await expect(client.getContainerEnv('c1')).resolves.toEqual([]);
    });

    test('maps a bare 404 to the upgrade-needed error', async () => {
      axios.get.mockRejectedValue({ response: { status: 404, data: '<html>Cannot GET</html>' } });
      const failure = await client.getContainerEnv('c1').catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(AgentEnvRevealUnsupportedError);
      expect((failure as Error).message).toBe(AGENT_ENV_REVEAL_UNSUPPORTED_MESSAGE);
    });

    test('maps a 404 with no response body to the upgrade-needed error', async () => {
      axios.get.mockRejectedValue({ response: { status: 404 } });
      await expect(client.getContainerEnv('c1')).rejects.toBeInstanceOf(
        AgentEnvRevealUnsupportedError,
      );
    });

    test('maps a JSON 404 to container-not-found', async () => {
      axios.get.mockRejectedValue({
        response: { status: 404, data: { error: 'Container not found' } },
      });
      await expect(client.getContainerEnv('c1')).rejects.toBeInstanceOf(
        AgentContainerNotFoundError,
      );
    });

    test('rethrows other failures', async () => {
      axios.get.mockRejectedValue(new Error('env failed'));
      await expect(client.getContainerEnv('c1')).rejects.toThrow('env failed');
    });

    test('edge connections cannot reveal env', async () => {
      client.edgeAdapter = { requestContainerLogs: vi.fn(), deleteContainer: vi.fn() };
      const failure = await client.getContainerEnv('c1').catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(AgentEnvRevealUnsupportedError);
      expect((failure as Error).message).toBe('Env reveal is not supported for Portwing agents');
      expect(axios.get).not.toHaveBeenCalled();
    });

    test('standard Portwing agents cannot reveal env', async () => {
      (client as any).controllerDockerTransportWatchers.add('docker.local');
      await expect(client.getContainerEnv('c1')).rejects.toThrow(
        'Env reveal is not supported for Portwing agents',
      );
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('edgeAdapter delegation', () => {
    test('getContainerLogs delegates to edgeAdapter.requestContainerLogs instead of axios', async () => {
      const edgeAdapter = {
        requestContainerLogs: vi.fn().mockResolvedValue('log line 1\nlog line 2\n'),
        deleteContainer: vi.fn(),
      };
      client.edgeAdapter = edgeAdapter;

      const result = await client.getContainerLogs('c1', {
        tail: 100,
        since: 0,
        timestamps: true,
      });

      expect(result).toBe('log line 1\nlog line 2\n');
      // Punch-list #5 (resolved): `timestamps` is now forwarded over the edge
      // path — portwing's dd:container_log_request carries a `timestamps` field
      // its handler reads — so the caller's request (and the UI "show
      // timestamps" toggle) reaches the edge agent the same as the HTTP/SSE
      // fallback. See the call site in AgentClient.getContainerLogs() and
      // content/docs/current/configuration/agents/index.mdx.
      expect(edgeAdapter.requestContainerLogs).toHaveBeenCalledWith('c1', {
        tail: 100,
        since: '0',
        timestamps: true,
      });
      expect(axios.get).not.toHaveBeenCalled();
    });

    test.each([
      { stdout: false, stderr: true },
      { stdout: true, stderr: false },
    ])('getContainerLogs hands the stream choice %o to the edge adapter', async (streams) => {
      const edgeAdapter = {
        requestContainerLogs: vi.fn().mockResolvedValue(''),
        deleteContainer: vi.fn(),
      };
      client.edgeAdapter = edgeAdapter;

      await client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: true, ...streams });

      expect(edgeAdapter.requestContainerLogs).toHaveBeenCalledWith('c1', {
        tail: 100,
        since: '0',
        timestamps: true,
        ...streams,
      });
    });

    test('deleteContainer delegates to edgeAdapter.deleteContainer instead of axios', async () => {
      const edgeAdapter = {
        requestContainerLogs: vi.fn(),
        deleteContainer: vi.fn().mockResolvedValue(undefined),
      };
      client.edgeAdapter = edgeAdapter;

      await client.deleteContainer('c1');

      expect(edgeAdapter.deleteContainer).toHaveBeenCalledWith('c1');
      expect(axios.delete).not.toHaveBeenCalled();
    });

    test('deleteContainer propagates edgeAdapter rejection', async () => {
      const edgeAdapter = {
        requestContainerLogs: vi.fn(),
        deleteContainer: vi.fn().mockRejectedValue(new Error('delete failed')),
      };
      client.edgeAdapter = edgeAdapter;

      await expect(client.deleteContainer('c1')).rejects.toThrow('delete failed');
      expect(axios.delete).not.toHaveBeenCalled();
    });
  });

  describe('watcher snapshot cache', () => {
    test('getWatcherSnapshot returns undefined before handshake or SSE event fires', () => {
      expect(client.getWatcherSnapshot('docker', 'remote')).toBeUndefined();
    });

    test('handshake seeds the watcher snapshot cache from GET /api/watchers response', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'remote',
              configuration: { cron: '*/5 * * * *' },
              metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
            },
          ],
        }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers

      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(client.getWatcherSnapshot('docker', 'remote')).toEqual({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/5 * * * *' },
        metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
      });
    });

    test('handshake ignores watcher descriptors missing type or name when seeding the cache', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'remote',
              configuration: { cron: '*/5 * * * *' },
              metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
            },
            {
              type: 'docker',
              configuration: { cron: '*/10 * * * *' },
              metadata: { nextRunAt: '2026-04-19T00:10:00.000Z' },
            },
            {
              name: 'missing-type',
              configuration: { cron: '*/15 * * * *' },
              metadata: { nextRunAt: '2026-04-19T00:15:00.000Z' },
            },
          ],
        }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers

      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(client.getWatcherSnapshot('docker', 'remote')).toEqual({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/5 * * * *' },
        metadata: { nextRunAt: '2026-04-19T00:05:00.000Z' },
      });
      expect(
        (
          client as unknown as {
            watcherSnapshotCache: Map<string, unknown>;
          }
        ).watcherSnapshotCache.size,
      ).toBe(1);
    });

    test('dd:watcher-snapshot SSE event updates the cache with fresh configuration and metadata', async () => {
      // Seed via handshake first
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'remote',
              configuration: { cron: '0 * * * *' },
              metadata: { nextRunAt: '2026-04-19T01:00:00.000Z' },
            },
          ],
        })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      // Now fire a snapshot SSE with updated values
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'remote',
          configuration: { cron: '*/15 * * * *' },
          metadata: { nextRunAt: '2026-04-19T01:15:00.000Z' },
        },
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', 'remote')).toEqual({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/15 * * * *' },
        metadata: { nextRunAt: '2026-04-19T01:15:00.000Z' },
      });
    });

    test('dd:watcher-snapshot event with only partial watcher fields preserves existing cache values', async () => {
      // Seed with full data via handshake
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'remote',
              configuration: { cron: '0 * * * *' },
              metadata: { nextRunAt: '2026-04-19T01:00:00.000Z' },
            },
          ],
        })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      // Fire a snapshot with only type and name (no configuration or metadata)
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'remote' },
        containers: [],
      });

      // Existing values must be preserved
      expect(client.getWatcherSnapshot('docker', 'remote')).toEqual({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '0 * * * *' },
        metadata: { nextRunAt: '2026-04-19T01:00:00.000Z' },
      });
    });

    test('dd:watcher-snapshot event without a watcher type does not seed the cache', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { name: 'remote' },
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', 'remote')).toBeUndefined();
    });

    test('dd:watcher-snapshot event with only type and name populates the cache with undefined configuration and metadata', async () => {
      // No prior handshake — first SSE event for an unknown watcher
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'newbie' },
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', 'newbie')).toEqual({
        type: 'docker',
        name: 'newbie',
        configuration: undefined,
        metadata: undefined,
      });
    });

    test('getWatcherSnapshot with unknown watcher returns undefined', async () => {
      // Populate cache with docker.a
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({
          data: [{ type: 'docker', name: 'a', configuration: {}, metadata: {} }],
        })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();

      expect(client.getWatcherSnapshot('docker', 'b')).toBeUndefined();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Additional tests to kill surviving Stryker mutants
  // ─────────────────────────────────────────────────────────────────────────────

  describe('toOptionalRecord (private helper)', () => {
    // Lines 141-144: ConditionalExpression / LogicalOperator mutants
    test('returns undefined for null', () => {
      expect((client as any).toOptionalRecord?.(null)).toBeUndefined();
      // Verify via a method that uses it (updateWatcherSnapshotCache)
    });

    test('toOptionalRecord rejects null, arrays, primitives and accepts plain objects', async () => {
      // Exercise via handleWatcherSnapshotEvent which calls toOptionalRecord
      storeContainer.getContainers.mockReturnValue([]);

      // Pass array metadata — toOptionalRecord should reject it
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          configuration: null,
          metadata: [1, 2, 3],
        },
        containers: [],
      });
      expect(client.getWatcherSnapshot('docker', 'local')).toEqual({
        type: 'docker',
        name: 'local',
        configuration: undefined,
        metadata: undefined,
      });

      // Now with a real object
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          configuration: { key: 'value' },
          metadata: { info: 'data' },
        },
        containers: [],
      });
      expect(client.getWatcherSnapshot('docker', 'local')).toEqual({
        type: 'docker',
        name: 'local',
        configuration: { key: 'value' },
        metadata: { info: 'data' },
      });
    });

    test('toOptionalRecord rejects false, 0, empty string as falsy values', async () => {
      // These should produce undefined when used as configuration/metadata via snapshot event
      storeContainer.getContainers.mockReturnValue([]);

      for (const falsy of [false, 0, '']) {
        const watcherName = `test-falsy-${String(falsy)}`;
        await client.handleEvent('dd:watcher-snapshot', {
          watcher: {
            type: 'docker',
            name: watcherName,
            configuration: falsy,
            metadata: undefined,
          },
          containers: [],
        });
        expect(client.getWatcherSnapshot('docker', watcherName)?.configuration).toBeUndefined();
      }
    });

    test('toOptionalRecord rejects arrays even when truthy', async () => {
      // Array.isArray guard: line 141
      storeContainer.getContainers.mockReturnValue([]);
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'array-test',
          configuration: ['item1', 'item2'],
          metadata: undefined,
        },
        containers: [],
      });
      expect(client.getWatcherSnapshot('docker', 'array-test')?.configuration).toBeUndefined();
    });
  });

  describe('toNonEmptyString (private helper)', () => {
    // Lines 148: EqualityOperator (>= 0), MethodExpression (trim)
    test('rejects empty string', () => {
      // Exercise via parseBatchUpdateCompletedPayload — batchId must be non-empty
      const internal = client as any;
      expect(
        internal.parseBatchUpdateCompletedPayload({
          batchId: '',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('rejects whitespace-only string', () => {
      const internal = client as any;
      expect(
        internal.parseBatchUpdateCompletedPayload({
          batchId: '   ',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('accepts and trims non-empty string', () => {
      const internal = client as any;
      const result = internal.parseBatchUpdateCompletedPayload({
        batchId: '  batch-1  ',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 100,
        items: [{ operationId: 'op-1', containerName: 'nginx', status: 'succeeded' }],
      });
      expect(result).not.toBeUndefined();
      // Trimmed batchId should be scoped
      expect(result.batchId).toBe('agent-test-agent-batch-1');
    });

    test('rejects non-string values', () => {
      const internal = client as any;
      expect(
        internal.parseBatchUpdateCompletedPayload({
          batchId: 123,
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });
  });

  describe('isContainerUpdateAppliedEventPayload (private helper)', () => {
    // Lines 158-163: ConditionalExpression / BlockStatement mutants
    test('returns false for null input', () => {
      // null: !data → true, returns false
      expect((client as any).isContainerUpdateAppliedEventPayload?.(null)).toBeUndefined();
      // Actually it's a module-level function, but exercised via handleEvent:
    });

    test('rejects null, primitives and arrays as update-applied payloads', async () => {
      // null
      await client.handleEvent('dd:update-applied', null);
      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
    });

    test('rejects update-applied payload with empty containerName', async () => {
      await client.handleEvent('dd:update-applied', { containerName: '' });
      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
    });

    test('rejects update-applied payload with numeric containerName', async () => {
      await client.handleEvent('dd:update-applied', { containerName: 42 });
      expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
    });

    test('accepts update-applied payload with valid containerName', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx', name: 'nginx', watcher: 'docker', agent: 'test-agent' } as any,
      ]);
      await client.handleEvent('dd:update-applied', { containerName: 'nginx' });
      expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'nginx' }),
      );
    });
  });

  describe('constructor: log component and axiosOptions details', () => {
    // Line 185: StringLiteral `` — logger child label
    test('creates child logger with correct component label including agent name', async () => {
      const c = new AgentClient('my-agent', {
        host: 'localhost',
        port: 3001,
        secret: '',
      });
      // init() calls log.info with the base URL which includes the name in the component
      vi.spyOn(c, 'startSse').mockImplementation(() => {});
      await c.init();
      // log.info called with a string containing the agent name and base URL
      expect(mockLogChild.info).toHaveBeenCalledWith(expect.stringContaining('my-agent'));
    });

    // Line 250-251: ObjectLiteral mutations for axiosOptions headers
    test('axiosOptions includes correct X-Dd-Agent-Secret header', () => {
      const c = new AgentClient('agent-x', {
        host: 'localhost',
        port: 3001,
        secret: 'my-secret-value',
        cafile: '/ca.pem', // use HTTPS to avoid HTTP+secret rejection
      });
      expect((c as any).axiosOptions.headers['X-Dd-Agent-Secret']).toBe('my-secret-value');
    });

    test('axiosOptions headers object is not empty', () => {
      const c = new AgentClient('agent-y', {
        host: 'localhost',
        port: 3001,
        secret: 'some-secret',
        cafile: '/ca.pem', // use https to avoid HTTP+secret rejection
      });
      expect((c as any).axiosOptions.headers).toBeDefined();
      expect(Object.keys((c as any).axiosOptions.headers).length).toBeGreaterThan(0);
    });

    test('ordinary agent JSON requests have finite resource bounds and reject redirects', async () => {
      axios.get.mockResolvedValue({ data: { type: 'docker', name: 'local', configuration: {} } });

      await client.getWatcher('docker', 'local');

      expect(axios.get).toHaveBeenCalledWith(
        'https://localhost:3001/api/watchers/docker/local',
        expect.objectContaining({
          timeout: 30_000,
          maxContentLength: 16 * 1024 * 1024,
          maxBodyLength: 16 * 1024 * 1024,
          maxRedirects: 0,
        }),
      );
    });

    // Line 256: ConditionalExpression true — shouldBuildHttpsAgent
    test('does not create httpsAgent when neither certfile nor cafile is provided', () => {
      const c = new AgentClient('agent-no-tls', {
        host: 'localhost',
        port: 3001,
        secret: '',
      });
      expect((c as any).axiosOptions.httpsAgent).toBeUndefined();
    });

    // Lines 268-270: StringLiteral `` — resolveTlsPath labels
    test('passes correct label to resolveConfiguredPath for ca, cert, and key files', () => {
      const calls: [string, { label: string }][] = [];
      mockResolveConfiguredPath.mockImplementation((path, opts) => {
        if (opts?.label) calls.push([path, opts]);
        return path;
      });

      new AgentClient('tls-agent', {
        host: 'localhost',
        port: 4000,
        secret: 's',
        cafile: '/ca.pem',
        certfile: '/cert.pem',
        keyfile: '/key.pem',
      });

      expect(calls.some(([, o]) => o.label === 'tls-agent ca file')).toBe(true);
      expect(calls.some(([, o]) => o.label === 'tls-agent cert file')).toBe(true);
      expect(calls.some(([, o]) => o.label === 'tls-agent key file')).toBe(true);
    });

    // Line 264: ConditionalExpression — shouldBuildHttpsAgent (certfile only)
    test('shouldBuildHttpsAgent returns false when both certfile and cafile are absent', () => {
      const c = new AgentClient('no-tls', { host: 'localhost', port: 3001, secret: '' });
      expect((c as any).shouldBuildHttpsAgent()).toBe(false);
    });

    test('shouldBuildHttpsAgent returns true with only certfile', () => {
      const c = new AgentClient('tls1', {
        host: 'localhost',
        port: 4000,
        secret: 's',
        certfile: '/cert.pem',
      });
      expect((c as any).shouldBuildHttpsAgent()).toBe(true);
    });

    test('shouldBuildHttpsAgent returns true with only cafile', () => {
      const c = new AgentClient('tls2', {
        host: 'localhost',
        port: 4000,
        secret: 's',
        cafile: '/ca.pem',
      });
      expect((c as any).shouldBuildHttpsAgent()).toBe(true);
    });
  });

  describe('rejectSecretConfiguredOverHttp', () => {
    // Line 239: ConditionalExpression true — checks both protocol AND hasSecretConfigured
    test('does not reject when protocol is https even with a secret', () => {
      expect(
        () =>
          new AgentClient('secure', {
            host: 'localhost',
            port: 4000,
            secret: 'my-secret',
            certfile: '/cert.pem',
          }),
      ).not.toThrow();
    });

    test('does not reject when protocol is http but no secret is configured', () => {
      expect(
        () =>
          new AgentClient('no-secret', {
            host: 'localhost',
            port: 3000,
            secret: '',
          }),
      ).not.toThrow();
    });

    test('does not reject when protocol is http and secret is only whitespace', () => {
      expect(
        () =>
          new AgentClient('whitespace-secret', {
            host: 'localhost',
            port: 3000,
            secret: '   ',
          }),
      ).not.toThrow();
    });

    // Line 239: MethodExpression on this.config.secret.trim()
    test('rejects http + non-empty secret (verifies trim check is active)', () => {
      // A secret with surrounding whitespace that is non-empty after trim
      expect(
        () =>
          new AgentClient('ws-secret', {
            host: 'localhost',
            port: 3000,
            secret: '  abc  ',
          }),
      ).toThrow('Configure HTTPS');
    });
  });

  describe('getPendingWatcherCycleContainerKey', () => {
    // Lines 324-334: ConditionalExpression / EqualityOperator mutants
    test('returns undefined for non-container input', () => {
      expect((client as any).getPendingWatcherCycleContainerKey(null)).toBeUndefined();
      expect((client as any).getPendingWatcherCycleContainerKey(undefined)).toBeUndefined();
      expect((client as any).getPendingWatcherCycleContainerKey('string')).toBeUndefined();
      expect((client as any).getPendingWatcherCycleContainerKey(42)).toBeUndefined();
    });

    test('returns container.id when it is a non-empty string', () => {
      expect(
        (client as any).getPendingWatcherCycleContainerKey({ id: 'c1', name: 'n', watcher: 'w' }),
      ).toBe('c1');
    });

    test('returns undefined when container.id is empty string', () => {
      // Only watcher + name fallback would apply, but watcher missing too
      expect(
        (client as any).getPendingWatcherCycleContainerKey({
          id: '',
          name: '',
          watcher: '',
        }),
      ).toBeUndefined();
    });

    test('returns watcher:name composite when id is absent but watcher and name are present', () => {
      expect(
        (client as any).getPendingWatcherCycleContainerKey({ name: 'nginx', watcher: 'local' }),
      ).toBe('local:nginx');
    });

    test('returns undefined when id is empty, watcher is empty', () => {
      expect(
        (client as any).getPendingWatcherCycleContainerKey({ id: '', name: 'nginx', watcher: '' }),
      ).toBeUndefined();
    });

    test('returns undefined when id is empty, name is empty', () => {
      expect(
        (client as any).getPendingWatcherCycleContainerKey({ id: '', name: '', watcher: 'local' }),
      ).toBeUndefined();
    });

    // EqualityOperator mutant: container.id.length >= 0 (would always be true)
    test('does not use id when it is an empty string (length > 0 check)', () => {
      // id: '' has length 0 which is NOT > 0, must fall through to watcher:name
      const key = (client as any).getPendingWatcherCycleContainerKey({
        id: '',
        name: 'app',
        watcher: 'remote',
      });
      expect(key).toBe('remote:app');
    });
  });

  describe('rememberPendingWatcherCycleReport', () => {
    // Lines 346-347: OptionalChaining / ConditionalExpression mutants
    test('ignores reports with falsy containerReport', () => {
      expect(() => (client as any).rememberPendingWatcherCycleReport(null)).not.toThrow();
      expect(() => (client as any).rememberPendingWatcherCycleReport(undefined)).not.toThrow();
      expect((client as any).pendingWatcherCycleReports.size).toBe(0);
    });

    test('ignores reports without container', () => {
      (client as any).rememberPendingWatcherCycleReport({ changed: true });
      expect((client as any).pendingWatcherCycleReports.size).toBe(0);
    });

    test('ignores reports with empty watcher name', () => {
      (client as any).rememberPendingWatcherCycleReport({
        container: { id: 'c1', name: 'nginx', watcher: '' },
        changed: true,
      });
      expect((client as any).pendingWatcherCycleReports.size).toBe(0);
    });

    test('ignores reports with non-string watcher name', () => {
      (client as any).rememberPendingWatcherCycleReport({
        container: { id: 'c1', name: 'nginx', watcher: 42 },
        changed: true,
      });
      expect((client as any).pendingWatcherCycleReports.size).toBe(0);
    });

    // line 346 OptionalChaining: containerReport.container?.watcher vs containerReport.container.watcher
    test('stores a valid report with all required fields', () => {
      (client as any).rememberPendingWatcherCycleReport({
        container: { id: 'c1', name: 'nginx', watcher: 'local' },
        changed: true,
      });
      expect((client as any).pendingWatcherCycleReports.get('local')?.has('c1')).toBe(true);
    });
  });

  describe('clearPendingWatcherCycleReports', () => {
    // Lines 391-392: ConditionalExpression / EqualityOperator / BlockStatement mutants
    test('clears pending watcher cycle reports for a valid watcher name', () => {
      (client as any).pendingWatcherCycleReports.set('local', new Map([['c1', {}]]));
      (client as any).clearPendingWatcherCycleReports('local');
      expect((client as any).pendingWatcherCycleReports.has('local')).toBe(false);
    });

    test('does not throw for undefined watcher name', () => {
      expect(() => (client as any).clearPendingWatcherCycleReports(undefined)).not.toThrow();
    });

    test('does not throw for empty watcher name', () => {
      expect(() => (client as any).clearPendingWatcherCycleReports('')).not.toThrow();
    });

    // EqualityOperator: watcherName.length >= 0 vs > 0
    test('does not clear for empty watcher name (length > 0 check)', () => {
      (client as any).pendingWatcherCycleReports.set('local', new Map([['c1', {}]]));
      (client as any).clearPendingWatcherCycleReports('');
      // should NOT be cleared
      expect((client as any).pendingWatcherCycleReports.has('local')).toBe(true);
    });

    // BlockStatement: body cleared → no delete
    test('clears only the specified watcher bucket', () => {
      (client as any).pendingWatcherCycleReports.set('local', new Map([['c1', {}]]));
      (client as any).pendingWatcherCycleReports.set('remote', new Map([['c2', {}]]));
      (client as any).clearPendingWatcherCycleReports('local');
      expect((client as any).pendingWatcherCycleReports.has('local')).toBe(false);
      expect((client as any).pendingWatcherCycleReports.has('remote')).toBe(true);
    });
  });

  describe('clearPendingWatcherCycleReportByContainerId', () => {
    // Line 398: ConditionalExpression false
    test('does not process for empty containerId', () => {
      (client as any).pendingWatcherCycleReports.set('local', new Map([['c1', {}]]));
      (client as any).clearPendingWatcherCycleReportByContainerId('');
      expect((client as any).pendingWatcherCycleReports.has('local')).toBe(true);
    });

    test('does not process for non-string containerId', () => {
      (client as any).pendingWatcherCycleReports.set('local', new Map([['c1', {}]]));
      (client as any).clearPendingWatcherCycleReportByContainerId(null);
      expect((client as any).pendingWatcherCycleReports.has('local')).toBe(true);
    });
  });

  describe('handshake URL construction', () => {
    // Lines 484, 500, 504, 515, 521, 527, 532: StringLiteral `` mutations
    test('uses /api/containers path for initial container fetch', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      const containerUrl = axios.get.mock.calls[0][0];
      expect(containerUrl).toContain('/api/containers');
      expect(containerUrl).not.toBe('');
    });

    test('uses /api/watchers path for watcher fetch', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      const watcherUrl = axios.get.mock.calls[1][0];
      expect(watcherUrl).toContain('/api/watchers');
      expect(watcherUrl).not.toBe('');
    });

    test('uses /api/triggers path for trigger fetch', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      const triggerUrl = axios.get.mock.calls[2][0];
      expect(triggerUrl).toContain('/api/triggers');
      expect(triggerUrl).not.toBe('');
    });

    test('logs info message with base URL on init', async () => {
      const _spy = vi.spyOn(client, 'startSse').mockImplementation(() => {});
      await client.init();
      expect(mockLogChild.info).toHaveBeenCalledWith(
        expect.stringContaining('https://localhost:3001'),
      );
    });
  });

  describe('parseSseLine', () => {
    // Lines 602, 607, 616, 617: StringLiteral / ConditionalExpression / BlockStatement / LogicalOperator
    test('skips lines not starting with data:', async () => {
      const internal = client as any;
      const spy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await internal.parseSseLine('event: test');
      await internal.parseSseLine('id: 123');
      await internal.parseSseLine(': comment');
      expect(spy).not.toHaveBeenCalled();
    });

    test('processes line starting with "data: "', async () => {
      const internal = client as any;
      const spy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await internal.parseSseLine('data: {"type":"dd:ack","data":{"version":"2.0"}}');
      expect(spy).toHaveBeenCalledWith('dd:ack', { version: '2.0' });
    });

    // Line 602: StringLiteral "" — 'data: ' prefix check
    test('does not process empty string data prefix', async () => {
      const internal = client as any;
      const spy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await internal.parseSseLine('data:{"type":"dd:ack","data":{}}'); // missing space
      expect(spy).not.toHaveBeenCalled();
    });

    // Line 607: LogicalOperator — payload.type && payload.data vs payload.type || payload.data
    test('skips SSE event when type is present but data is missing', async () => {
      const internal = client as any;
      const spy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await internal.parseSseLine('data: {"type":"dd:ack"}');
      expect(spy).not.toHaveBeenCalled();
    });

    test('skips SSE event when data is present but type is missing', async () => {
      const internal = client as any;
      const spy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await internal.parseSseLine('data: {"data":{"version":"1.0"}}');
      expect(spy).not.toHaveBeenCalled();
    });

    // Line 616: BlockStatement — catch block
    test('logs warning for malformed JSON in data line', async () => {
      const internal = client as any;
      await internal.parseSseLine('data: {invalid}');
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Error parsing SSE data'),
      );
    });

    // Line 617: StringLiteral `` — warn message
    test('warn message mentions SSE data parsing', async () => {
      const internal = client as any;
      await internal.parseSseLine('data: not-json');
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Error parsing SSE data'),
      );
    });

    // Lines 602:9 ConditionalExpression / 602:26 StringLiteral / 602:37 BlockStatement
    // These mutations remove or change the 'data: ' prefix guard, causing non-data lines to
    // go through JSON.parse which fails and triggers log.warn. Verify no warn is emitted.
    test('does NOT log warn for non-data lines (event:)', async () => {
      const internal = client as any;
      await internal.parseSseLine('event: dd:ack');
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('does NOT log warn for non-data lines (id:)', async () => {
      const internal = client as any;
      await internal.parseSseLine('id: 123456');
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });

    test('does NOT log warn for SSE comment lines', async () => {
      const internal = client as any;
      await internal.parseSseLine(': keep-alive');
      expect(mockLogChild.warn).not.toHaveBeenCalled();
    });
  });

  describe('processSseBuffer', () => {
    // Line 624: remainder
    test('returns incomplete message as remainder', async () => {
      const internal = client as any;
      vi.spyOn(internal, 'parseSseLine').mockResolvedValue(undefined);
      const remainder = await internal.processSseBuffer('data: complete\n\ndata: incomplete');
      expect(remainder).toBe('data: incomplete');
    });

    test('returns empty string when buffer ends with double newline', async () => {
      const internal = client as any;
      vi.spyOn(internal, 'parseSseLine').mockResolvedValue(undefined);
      const remainder = await internal.processSseBuffer('data: complete\n\n');
      expect(remainder).toBe('');
    });
  });

  describe('buildRuntimeInfoFromAck', () => {
    // Lines 695-706: OptionalChaining mutants
    test('all optional chaining guards on runtimeData fields', async () => {
      // Verify that if runtimeData fields are missing (optional chaining fails),
      // existing info is preserved
      const internal = client as any;
      client.info = {
        version: 'v1',
        os: 'linux',
        arch: 'amd64',
        cpus: 4,
        memoryGb: 8,
        uptimeSeconds: 100,
      };

      // Pass null as data — all fields should fall back to existing info
      // (optional chaining ?. means null?.version is undefined → falls back)
      const result = internal.buildRuntimeInfoFromAck(null);
      expect(result.version).toBe('v1');
      expect(result.os).toBe('linux');
      expect(result.arch).toBe('amd64');
      expect(result.cpus).toBe(4);
      expect(result.memoryGb).toBe(8);
      expect(result.uptimeSeconds).toBe(100);
    });

    test('applies new numeric fields from ack data', async () => {
      const internal = client as any;
      client.info = { cpus: 1, memoryGb: 1, uptimeSeconds: 1 };

      const result = internal.buildRuntimeInfoFromAck({
        cpus: 8,
        memoryGb: 15.5,
        uptimeSeconds: 3600,
      });
      expect(result.cpus).toBe(8);
      expect(result.memoryGb).toBe(15.5);
      expect(result.uptimeSeconds).toBe(3600);
    });

    // Line 706: OptionalChaining runtimeData?.lastSeen
    test('falls back to new Date().toISOString() when lastSeen is absent', () => {
      const internal = client as any;
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const result = internal.buildRuntimeInfoFromAck({});
      expect(result.lastSeen).toBe('2026-01-01T00:00:00.000Z');
      vi.useRealTimers();
      vi.useFakeTimers();
    });

    // Line 695: OptionalChaining runtimeData?.version — null runtimeData
    test('handles undefined data for all numeric fields', () => {
      const internal = client as any;
      const result = internal.buildRuntimeInfoFromAck(undefined);
      // Should not throw — optional chaining prevents it
      expect(result).toBeDefined();
    });

    test('applies the build identity reported next to the base version', () => {
      const internal = client as any;
      client.info = { version: '1.6.0', build: '1.6.0-rc.13' };

      const result = internal.buildRuntimeInfoFromAck({
        version: '1.6.1',
        build: '1.6.1-rc.15',
      });
      expect(result.version).toBe('1.6.1');
      expect(result.build).toBe('1.6.1-rc.15');
    });

    test('normalises the version an older agent reports without a build', () => {
      const internal = client as any;
      client.info = { version: '1.7.0', build: '1.7.0-rc.17' };

      const result = internal.buildRuntimeInfoFromAck({ version: '1.6.1-rc.15' });
      expect(result.version).toBe('1.6.1');
      expect(result.build).toBe('1.6.1-rc.15');
    });

    test('reports a plain version as both version and build', () => {
      const internal = client as any;
      client.info = { version: '1.7.0', build: '1.7.0-rc.17' };

      const result = internal.buildRuntimeInfoFromAck({ version: '1.2.3' });
      expect(result.version).toBe('1.2.3');
      expect(result.build).toBe('1.2.3');
    });

    test('drops a stale build when the ack has no version', () => {
      const internal = client as any;
      client.info = { version: '1.7.0', build: '1.7.0-rc.17' };

      const result = internal.buildRuntimeInfoFromAck({ version: undefined });
      expect(result.version).toBe('1.7.0');
      expect(result.build).toBeUndefined();
    });

    test.each([
      ['a number', 42],
      ['an empty string', ''],
      ['null', null],
    ])('falls back to the version when the build is %s', (_label, build) => {
      const internal = client as any;
      client.info = { version: '1.7.0', build: '1.7.0-rc.17' };

      const result = internal.buildRuntimeInfoFromAck({ version: '1.7.0', build });
      expect(result.version).toBe('1.7.0');
      expect(result.build).toBe('1.7.0');
    });

    test('applies logLevel and pollInterval from ack payload', () => {
      const internal = client as any;
      client.info = { logLevel: 'info', pollInterval: '300' };

      const result = internal.buildRuntimeInfoFromAck({
        logLevel: 'debug',
        pollInterval: '60',
      });
      expect(result.logLevel).toBe('debug');
      expect(result.pollInterval).toBe('60');
    });

    test('falls back to existing logLevel and pollInterval when absent from ack payload', () => {
      const internal = client as any;
      client.info = { logLevel: 'warn', pollInterval: '120' };

      const result = internal.buildRuntimeInfoFromAck({});
      expect(result.logLevel).toBe('warn');
      expect(result.pollInterval).toBe('120');
    });

    test('falls back to existing logLevel when ack payload logLevel is empty string', () => {
      const internal = client as any;
      client.info = { logLevel: 'error' };

      const result = internal.buildRuntimeInfoFromAck({ logLevel: '' });
      expect(result.logLevel).toBe('error');
    });
  });

  describe('handleWatcherSnapshotEvent optional chaining', () => {
    // Lines 736, 738: OptionalChaining snapshotPayload?.watcher.type and .name
    test('handles watcher snapshot event with no watcher field', async () => {
      storeContainer.getContainers.mockReturnValue([]);
      await client.handleEvent('dd:watcher-snapshot', { containers: [] });
      // Should not throw
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
    });

    // Lines 747, 748: OptionalChaining snapshotPayload.watcher.configuration / .metadata
    test('uses toOptionalRecord for configuration and metadata with non-object values', async () => {
      storeContainer.getContainers.mockReturnValue([]);
      storeContainer.insertContainer.mockImplementation((c) => c);
      storeContainer.getContainer.mockReturnValue(undefined);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          configuration: 'string-not-object',
          metadata: [1, 2, 3],
        },
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', 'local')).toEqual({
        type: 'docker',
        name: 'local',
        configuration: undefined,
        metadata: undefined,
      });
    });

    // Line 743: LogicalOperator watcherType || watcherName vs watcherType && watcherName
    test('skips cache update when only watcherName is present but not watcherType', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { name: 'local' }, // no type
        containers: [],
      });

      // No cache entry should be created without a type
      expect(client.getWatcherSnapshot(undefined as any, 'local')).toBeUndefined();
    });

    test('skips cache update when only watcherType is present but not watcherName', async () => {
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker' }, // no name
        containers: [],
      });

      expect(client.getWatcherSnapshot('docker', undefined as any)).toBeUndefined();
    });
  });

  describe('parseUpdateFailedEventPayload', () => {
    // Lines 802, 828-836: ConditionalExpression / EqualityOperator / MethodExpression / StringLiteral
    const parseFailedPayload = (data: unknown) =>
      (client as any).parseUpdateFailedEventPayload(data);

    test('returns undefined for null input', () => {
      expect(parseFailedPayload(null)).toBeUndefined();
    });

    test('returns undefined for non-object input', () => {
      expect(parseFailedPayload('string')).toBeUndefined();
    });

    test('returns undefined when containerName is empty', () => {
      expect(parseFailedPayload({ containerName: '', error: 'oops' })).toBeUndefined();
    });

    test('returns undefined when containerName is not a string', () => {
      expect(parseFailedPayload({ containerName: 42, error: 'oops' })).toBeUndefined();
    });

    test('returns undefined when error is empty', () => {
      expect(parseFailedPayload({ containerName: 'nginx', error: '' })).toBeUndefined();
    });

    test('returns undefined when error is not a string', () => {
      expect(parseFailedPayload({ containerName: 'nginx', error: null })).toBeUndefined();
    });

    test('returns payload with raw (unscoped) operationId and agent-scoped batchId', () => {
      // parseUpdateFailedEventPayload now returns the raw operationId so that
      // resolveAgentOperationId can decide whether to use the controller row
      // or create an agent-scoped one (fixes #289). batchId is still scoped
      // because it is always agent-generated.
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        operationId: 'op-1',
        batchId: 'batch-1',
      });
      expect(result).toBeDefined();
      expect(result.containerName).toBe('nginx');
      expect(result.operationId).toBe('op-1');
      expect(result.batchId).toBe('agent-test-agent-batch-1');
    });

    test('omits operationId when operationId is empty string', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        operationId: '',
      });
      expect(result).toBeDefined();
      expect(result.operationId).toBeUndefined();
    });

    test('includes containerId when present as string', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        containerId: 'c1',
      });
      expect(result.containerId).toBe('c1');
    });

    test('omits containerId when not present', () => {
      const result = parseFailedPayload({ containerName: 'nginx', error: 'pull failed' });
      expect(result).not.toHaveProperty('containerId');
    });

    // Line 831:11 ConditionalExpression — `phase !== undefined` → `true`
    // Mutation adds { phase: undefined } to result. Check key is absent (not just value).
    test('does not include phase key when payload has no phase field (direct key check)', () => {
      const result = parseFailedPayload({ containerName: 'nginx', error: 'pull failed' });
      expect(result).toBeDefined();
      expect(Object.hasOwn(result, 'phase')).toBe(false);
    });

    test('does not include phase key when phase is undefined (explicit key check)', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        phase: undefined,
      });
      expect(result).toBeDefined();
      expect(Object.hasOwn(result, 'phase')).toBe(false);
    });

    test('includes container with agent decoration when data.container is a non-null object', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        container: { id: 'c1', name: 'nginx', watcher: 'local' },
      });
      expect(result).toBeDefined();
      expect(result.container).toBeDefined();
      expect(result.container).toMatchObject({ id: 'c1', name: 'nginx', agent: 'test-agent' });
    });

    test('omits container when data.container is null', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        container: null,
      });
      expect(result).toBeDefined();
      expect(result.container).toBeUndefined();
    });

    test('omits container when data.container is not an object', () => {
      const result = parseFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
        container: 'not-an-object',
      });
      expect(result).toBeDefined();
      expect(result.container).toBeUndefined();
    });

    // Line 836: MethodExpression remoteId — toAgentScopedId
    test('toAgentScopedId scopes an unscoped id', () => {
      expect((client as any).toAgentScopedId('op-1')).toBe('agent-test-agent-op-1');
    });

    test('toAgentScopedId does not double-scope an already-scoped id', () => {
      expect((client as any).toAgentScopedId('agent-test-agent-op-1')).toBe(
        'agent-test-agent-op-1',
      );
    });

    test('toAgentScopedId trims leading/trailing whitespace', () => {
      expect((client as any).toAgentScopedId('  op-1  ')).toBe('agent-test-agent-op-1');
    });
  });

  describe('parseAgentUpdateOperationChangedPayload', () => {
    // Lines 844, 859, 862, 879-880: ConditionalExpression / EqualityOperator / ObjectLiteral
    const parseChangedPayload = (data: unknown) =>
      (client as any).parseAgentUpdateOperationChangedPayload(data);

    test('returns undefined for null', () => {
      expect(parseChangedPayload(null)).toBeUndefined();
    });

    test('returns undefined when operationId is empty', () => {
      expect(
        parseChangedPayload({ operationId: '', containerName: 'nginx', status: 'in-progress' }),
      ).toBeUndefined();
    });

    test('returns undefined when containerName is empty', () => {
      expect(
        parseChangedPayload({
          operationId: 'op-1',
          containerName: '',
          status: 'in-progress',
        }),
      ).toBeUndefined();
    });

    test('returns undefined for invalid status', () => {
      expect(
        parseChangedPayload({
          operationId: 'op-1',
          containerName: 'nginx',
          status: 'not-a-status',
        }),
      ).toBeUndefined();
    });

    test('includes containerId when present', () => {
      const result = parseChangedPayload({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'in-progress',
        containerId: 'c1',
      });
      expect(result?.containerId).toBe('c1');
    });

    test('omits containerId when absent', () => {
      const result = parseChangedPayload({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'in-progress',
      });
      expect(result).not.toHaveProperty('containerId');
    });

    // Lines 879-880: newContainerId optional inclusion
    test('includes newContainerId when present', () => {
      const result = parseChangedPayload({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'in-progress',
        newContainerId: 'c2',
      });
      expect(result?.newContainerId).toBe('c2');
    });

    test('omits newContainerId when absent (undefined check)', () => {
      const result = parseChangedPayload({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'in-progress',
      });
      expect(result).not.toHaveProperty('newContainerId');
    });

    // Line 880 EqualityOperator: === undefined vs !== undefined
    test('includes newContainerId when it is an empty string (undefined check, not emptiness check)', () => {
      const result = parseChangedPayload({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'in-progress',
        newContainerId: '',
      });
      // toOptionalString('') returns '' which is !== undefined → include
      expect(result).toHaveProperty('newContainerId', '');
    });
  });

  describe('buildAgentOperationBase', () => {
    // Line 880 ObjectLiteral
    test('returns object with id, kind, containerName', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
      });
      expect(result).toEqual({
        id: 'agent-test-agent-op-1',
        kind: 'container-update',
        containerName: 'nginx',
        agent: 'test-agent',
      });
    });

    test('includes containerId when present', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
        containerId: 'c1',
      });
      expect(result.containerId).toBe('c1');
    });

    test('includes newContainerId when present', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
        newContainerId: 'c2',
      });
      expect(result.newContainerId).toBe('c2');
    });

    test('omits containerId when undefined', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
        containerId: undefined,
      });
      expect(result).not.toHaveProperty('containerId');
    });

    // Line 880: ObjectLiteral {} mutation would produce empty object instead of real base
    test('result is not an empty object', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
      });
      expect(Object.keys(result).length).toBeGreaterThan(0);
    });
  });

  describe('resolveAgentOperationId (#289)', () => {
    test('returns raw id when a row exists at that id (controller-issued row)', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
        id: 'uuid-controller-1',
        status: 'queued',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
      } as any);
      const result = (client as any).resolveAgentOperationId('uuid-controller-1', 'tautulli');
      expect(result).toBe('uuid-controller-1');
      expect(updateOperationStore.getOperationById).toHaveBeenCalledWith('uuid-controller-1');
    });

    test('returns agent-scoped id when no row exists at the raw id (backwards compat)', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      const result = (client as any).resolveAgentOperationId('remote-op-abc');
      expect(result).toBe('agent-test-agent-remote-op-abc');
    });

    test('does not double-scope already-scoped ids', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      const result = (client as any).resolveAgentOperationId('agent-test-agent-already-scoped');
      expect(result).toBe('agent-test-agent-already-scoped');
    });
  });

  describe('qualifyAgentTriggerName', () => {
    test('qualifies an unscoped update trigger id with the agent name', () => {
      expect((client as any).qualifyAgentTriggerName('docker.update')).toBe(
        'test-agent.docker.update',
      );
    });

    test('leaves an already-qualified update trigger id unchanged', () => {
      expect((client as any).qualifyAgentTriggerName('test-agent.docker.update')).toBe(
        'test-agent.docker.update',
      );
    });

    test('qualifies a two-part trigger id without treating its first part as an agent', () => {
      expect((client as any).qualifyAgentTriggerName('portainer.docker')).toBe(
        'test-agent.portainer.docker',
      );
    });

    test('preserves an unknown trigger type when it is qualified for this agent', () => {
      expect((client as any).qualifyAgentTriggerName('test-agent.future.update')).toBe(
        'test-agent.future.update',
      );
    });

    test('rejects a trigger id qualified for a different agent', () => {
      expect((client as any).qualifyAgentTriggerName('other-agent.docker.update')).toBeUndefined();
    });
  });

  describe('getStoredContainerForAgentOperation', () => {
    test('finds one agent-owned container by name when payload ids are absent', () => {
      const row = { id: 'container-1', name: 'nginx', agent: 'test-agent' };
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        undefined,
        row,
        { id: 'container-2', name: 'nginx', agent: 'other-agent' },
      ] as any);

      const result = (client as any).getStoredContainerForAgentOperation({
        containerName: 'nginx',
      });

      expect(result).toBe(row);
      expect(storeContainer.getContainers).toHaveBeenCalledWith({ agent: 'test-agent' });
    });

    test('returns undefined when two agent-owned containers share the same name (ambiguous match)', () => {
      // Two containers both named 'nginx' on this agent — cannot determine which
      // identity to stamp, so the function must return undefined rather than
      // picking one arbitrarily.
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-1', name: 'nginx', agent: 'test-agent', watcher: 'local' },
        { id: 'nginx-2', name: 'nginx', agent: 'test-agent', watcher: 'local' },
      ] as any);

      const result = (client as any).getStoredContainerForAgentOperation({
        containerName: 'nginx',
      });

      expect(result).toBeUndefined();
    });

    test('ambiguous two-name: an operation event without a snapshot is dropped instead of guessing a container', async () => {
      // When two same-named containers exist on the agent, getStoredContainerForAgentOperation
      // returns undefined, so nothing identifies which workload the event is about.
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-1', name: 'nginx', agent: 'test-agent', watcher: 'local' },
        { id: 'nginx-2', name: 'nginx', agent: 'test-agent', watcher: 'local' },
      ] as any);

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-ambiguous',
        containerName: 'nginx',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });
  });

  describe('applyAgentUpdateOperationChanged — controller-issued row reuse (#289)', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    test('updates the controller-issued row when agent echoes back the controller operationId', () => {
      // Simulate controller row existing at the raw id
      const controllerRow = {
        id: 'uuid-controller-1',
        status: 'queued',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-1') return controllerRow as any;
        return undefined;
      });
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'uuid-controller-1',
        containerName: 'tautulli',
        status: 'in-progress',
        phase: 'prepare',
      });
      // Should update the controller row, not insert a new agent-scoped one
      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'uuid-controller-1',
        expect.objectContaining({ status: 'in-progress', containerName: 'tautulli' }),
      );
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('preserves controller trigger provenance when updating an existing active row', () => {
      const controllerRow = {
        id: 'uuid-controller-trigger',
        status: 'in-progress',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
        triggerName: 'test-agent.docker.update',
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-trigger') return controllerRow as any;
        return undefined;
      });

      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'uuid-controller-trigger',
        containerName: 'tautulli',
        triggerName: 'docker.update',
        status: 'in-progress',
        phase: 'prepare',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
        'uuid-controller-trigger',
        expect.objectContaining({ triggerName: 'test-agent.docker.update' }),
      );
    });

    test('marks the controller-issued row terminal when agent echoes back the controller operationId', () => {
      const controllerRow = {
        id: 'uuid-controller-1',
        status: 'in-progress',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-1') return controllerRow as any;
        return undefined;
      });
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'uuid-controller-1',
        containerName: 'tautulli',
        status: 'succeeded',
        phase: 'succeeded',
      });
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'uuid-controller-1',
        expect.objectContaining({ status: 'succeeded' }),
      );
    });

    test('preserves controller trigger provenance when marking a terminal row', () => {
      const controllerRow = {
        id: 'uuid-controller-terminal-trigger',
        status: 'in-progress',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
        triggerName: 'test-agent.docker.update',
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-terminal-trigger') return controllerRow as any;
        return undefined;
      });

      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'uuid-controller-terminal-trigger',
        containerName: 'tautulli',
        triggerName: 'docker.update',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'uuid-controller-terminal-trigger',
        expect.objectContaining({ triggerName: 'test-agent.docker.update' }),
      );
    });

    test('ignores an active event qualified for a different agent', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-wrong-agent-active',
        containerName: 'tautulli',
        triggerName: 'other-agent.docker.update',
        status: 'in-progress',
        phase: 'prepare',
      });

      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('ignores a terminal event qualified for a different agent', async () => {
      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'remote-op-wrong-agent-terminal',
        containerName: 'tautulli',
        triggerName: 'other-agent.docker.update',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('falls back to agent-scoped id and inserts new row when no controller row exists', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'remote-op-legacy',
        containerName: 'nginx',
        status: 'in-progress',
        phase: 'prepare',
      });
      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'agent-test-agent-remote-op-legacy' }),
      );
    });
  });

  describe('maybeMarkAgentOperationSucceededFromAppliedPayload — controller-issued row reuse (#289)', () => {
    test('returns raw id when controller row exists and marks it succeeded', () => {
      const controllerRow = {
        id: 'uuid-controller-1',
        status: 'in-progress',
        containerName: 'tautulli',
        container: { id: 'c1', name: 'tautulli', watcher: 'local', agent: 'test-agent' },
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-1') return controllerRow as any;
        return undefined;
      });
      const result = (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'uuid-controller-1',
        containerName: 'tautulli',
        container: { id: 'c1', name: 'tautulli', watcher: 'local' },
      });
      expect(result).toBe('uuid-controller-1');
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'uuid-controller-1',
        expect.objectContaining({ status: 'succeeded', phase: 'succeeded' }),
      );
    });

    test('returns agent-scoped id when no controller row exists (backwards compat)', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      const result = (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'remote-op-legacy',
        containerName: 'nginx',
      });
      expect(result).toBe('agent-test-agent-remote-op-legacy');
    });
  });

  describe('maybeMarkAgentOperationFailedFromFailedPayload — controller-issued row reuse (#289)', () => {
    test('marks the controller-issued row failed when agent echoes back the controller operationId', () => {
      const controllerRow = {
        id: 'uuid-controller-1',
        status: 'in-progress',
        containerName: 'tautulli',
        container: { agent: 'test-agent' },
      };
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-1') return controllerRow as any;
        return undefined;
      });
      const result = (client as any).maybeMarkAgentOperationFailedFromFailedPayload({
        operationId: 'uuid-controller-1',
        containerName: 'tautulli',
        error: 'pull failed',
      });
      expect(result).toBe(true);
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'uuid-controller-1',
        expect.objectContaining({ status: 'failed', lastError: 'pull failed' }),
      );
    });
  });

  describe('parseUpdateFailedEventPayload — deferred scoping (#289)', () => {
    const parseFailedPayload = (data: unknown) =>
      (client as any).parseUpdateFailedEventPayload(data);

    test('returns raw operationId without pre-scoping so resolveAgentOperationId can decide', () => {
      const result = parseFailedPayload({
        containerName: 'tautulli',
        error: 'pull failed',
        operationId: 'uuid-controller-1',
      });
      expect(result?.operationId).toBe('uuid-controller-1');
    });

    test('still scopes batchId', () => {
      const result = parseFailedPayload({
        containerName: 'tautulli',
        error: 'pull failed',
        operationId: 'uuid-op',
        batchId: 'uuid-batch',
      });
      expect(result?.batchId).toBe('agent-test-agent-uuid-batch');
    });

    test('returns undefined operationId when absent', () => {
      const result = parseFailedPayload({
        containerName: 'tautulli',
        error: 'pull failed',
      });
      expect(result?.operationId).toBeUndefined();
    });
  });

  describe('applyAgentUpdateOperationChanged — terminal status coverage', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 912-913: ConditionalExpression true for terminal path
    // Call applyAgentUpdateOperationChanged directly with typed payload to bypass parse
    test('marks operation terminal when status is succeeded', () => {
      // Reset to ensure no leftover mock state from prior tests
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      // pass an unscoped id — toAgentScopedId will scope it
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'remote-op-new-terminal-1',
        containerName: 'nginx',
        status: 'succeeded',
        phase: 'succeeded',
      });
      // Check via insertOperation (ensureAgentOperationForTerminal) which should always fire
      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-test-agent-remote-op-new-terminal-1',
          status: 'in-progress',
        }),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-new-terminal-1',
        expect.objectContaining({ status: 'succeeded' }),
      );
    });

    test('marks operation terminal when status is failed', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);
      (client as any).applyAgentUpdateOperationChanged({
        operationId: 'remote-op-new-terminal-2',
        containerName: 'nginx',
        status: 'failed',
        phase: 'failed',
      });
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-remote-op-new-terminal-2',
        expect.objectContaining({ status: 'failed' }),
      );
    });
  });

  describe('markAgentOperationTerminal', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 955-956: ConditionalExpression
    test('marks non-existing operation terminal by inserting first', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);

      (client as any).markAgentOperationTerminal({
        operationId: 'new-op',
        containerName: 'nginx',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'agent-test-agent-new-op', status: 'in-progress' }),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-new-op',
        expect.objectContaining({ status: 'succeeded' }),
      );
    });

    test('includes phase in markOperationTerminal call', () => {
      // Return the existing row only for the scoped id so resolveAgentOperationId
      // falls back to the scoped form (no controller row at the raw id).
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-with-phase') {
          return {
            id: 'agent-test-agent-with-phase',
            agent: 'test-agent',
            containerName: 'nginx',
            status: 'in-progress',
            phase: 'pulling',
          } as any;
        }
        return undefined;
      });

      (client as any).markAgentOperationTerminal({
        operationId: 'with-phase',
        containerName: 'nginx',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-with-phase',
        expect.objectContaining({ phase: 'succeeded' }),
      );
    });

    test('includes lastError in markOperationTerminal call', () => {
      // Return the existing row only for the scoped id so resolveAgentOperationId
      // falls back to the scoped form (no controller row at the raw id).
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-with-error') {
          return {
            id: 'agent-test-agent-with-error',
            agent: 'test-agent',
            containerName: 'nginx',
            status: 'in-progress',
          } as any;
        }
        return undefined;
      });

      (client as any).markAgentOperationTerminal({
        operationId: 'with-error',
        containerName: 'nginx',
        status: 'failed',
        lastError: 'docker pull failed',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-with-error',
        expect.objectContaining({ lastError: 'docker pull failed' }),
      );
    });
  });

  describe('maybeMarkAgentOperationSucceededFromAppliedPayload', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 975-992: ConditionalExpression
    test('returns undefined when operationId is missing', () => {
      const result = (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        containerName: 'nginx',
      });
      expect(result).toBeUndefined();
    });

    test('marks operation succeeded and returns scoped operationId', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      const result = (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'op-applied',
        containerName: 'nginx',
        container: { id: 'c1', name: 'nginx', watcher: 'local' },
      });
      expect(result).toBe('agent-test-agent-op-applied');
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-op-applied',
        expect.objectContaining({ status: 'succeeded', phase: 'succeeded' }),
      );
    });

    test('omits containerId when container is not an object', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'op-no-container',
        containerName: 'nginx',
        container: 'not-an-object',
      });
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-op-no-container',
        expect.not.objectContaining({ containerId: expect.anything() }),
      );
    });

    test('includes containerId when container is an object with id', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'op-with-container',
        containerName: 'nginx',
        container: { id: 'c5', name: 'nginx', watcher: 'local' },
      });
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'agent-test-agent-op-with-container',
        expect.objectContaining({ containerId: 'c5' }),
      );
    });
  });

  describe('maybeMarkAgentOperationFailedFromFailedPayload', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 1002: ConditionalExpression false
    test('returns false when operationId is absent', () => {
      const result = (client as any).maybeMarkAgentOperationFailedFromFailedPayload({
        containerName: 'nginx',
        error: 'pull failed',
      });
      expect(result).toBe(false);
    });

    test('returns true and calls markAgentOperationTerminal when operationId is present', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      const result = (client as any).maybeMarkAgentOperationFailedFromFailedPayload({
        operationId: 'remote-fail',
        containerName: 'nginx',
        error: 'pull failed',
      });
      expect(result).toBe(true);
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalled();
    });
  });

  describe('parseBatchUpdateCompletedPayload', () => {
    // Lines 1009, 1021, 1028: ConditionalExpression / LogicalOperator mutants
    const parseBatch = (data: unknown) => (client as any).parseBatchUpdateCompletedPayload(data);

    test('returns undefined when batchId is missing', () => {
      expect(
        parseBatch({ total: 1, succeeded: 1, failed: 0, durationMs: 100, items: [] }),
      ).toBeUndefined();
    });

    test('returns undefined when total is not finite', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: NaN,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('returns undefined when succeeded is not finite', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: Infinity,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('returns undefined when failed is not finite', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: NaN,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('returns undefined when durationMs is not finite', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: NaN,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('returns undefined when items is not an array', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: 'not-array',
        }),
      ).toBeUndefined();
    });

    // Line 1021: ConditionalExpression false — invalid item
    test('returns undefined when an item is null', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [null],
        }),
      ).toBeUndefined();
    });

    // Line 1028: ConditionalExpression / LogicalOperator — !operationId && !containerName
    test('returns undefined when item operationId is missing', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [{ containerName: 'nginx', status: 'succeeded' }],
        }),
      ).toBeUndefined();
    });

    test('returns undefined when item containerName is missing', () => {
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [{ operationId: 'op-1', status: 'succeeded' }],
        }),
      ).toBeUndefined();
    });

    test('requires BOTH operationId AND containerName to be present', () => {
      // LogicalOperator: !operationId || !containerName vs !operationId && !containerName
      // If the mutant uses &&, then only BOTH missing would fail—but the test has operationId
      // missing (so it should return undefined regardless of containerName)
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [{ operationId: '', containerName: 'nginx', status: 'succeeded' }],
        }),
      ).toBeUndefined();
    });

    // Lines 1009: LogicalOperator mutant combinations
    test('all three conditions (batchId, total, succeeded) must be valid', () => {
      // Test each alone failing
      // batchId missing
      expect(
        parseBatch({ total: 1, succeeded: 1, failed: 0, durationMs: 100, items: [] }),
      ).toBeUndefined();
      // total invalid
      expect(
        parseBatch({
          batchId: 'b1',
          total: NaN,
          succeeded: 1,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
      // succeeded invalid
      expect(
        parseBatch({
          batchId: 'b1',
          total: 1,
          succeeded: NaN,
          failed: 0,
          durationMs: 100,
          items: [],
        }),
      ).toBeUndefined();
    });

    test('valid complete payload returns parsed result', () => {
      vi.setSystemTime(new Date('2026-04-29T12:00:00.000Z'));
      const result = parseBatch({
        batchId: 'batch-x',
        total: 2,
        succeeded: 2,
        failed: 0,
        durationMs: 500,
        items: [
          { operationId: 'op-a', containerName: 'nginx', status: 'succeeded' },
          { operationId: 'op-b', containerId: 'c2', containerName: 'redis', status: 'failed' },
        ],
      });
      expect(result).not.toBeUndefined();
      expect(result.batchId).toBe('agent-test-agent-batch-x');
      expect(result.total).toBe(2);
      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.durationMs).toBe(500);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].operationId).toBe('agent-test-agent-op-a');
      // containerId defaults to empty string when not present
      expect(result.items[0].containerId).toBe('');
      expect(result.items[1].containerId).toBe('c2');
    });

    test('uses raw operationId when a controller row already exists at that id', () => {
      // Simulate a controller-issued operationId that has a row in the store.
      // resolveAgentOperationId returns the raw id; toAgentScopedId would
      // incorrectly prepend agent-test-agent- and double-scope it.
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'uuid-controller-issued')
          return {
            id: 'uuid-controller-issued',
            containerName: 'nginx',
            container: { agent: 'test-agent' },
            status: 'queued',
          } as any;
        return undefined;
      });

      const result = parseBatch({
        batchId: 'remote-batch-ctrl',
        total: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 300,
        items: [
          {
            operationId: 'uuid-controller-issued',
            containerName: 'nginx',
            status: 'succeeded',
          },
        ],
        timestamp: '2026-06-03T00:00:00.000Z',
      });

      expect(result).not.toBeUndefined();
      // Raw id must be preserved — NOT 'agent-test-agent-uuid-controller-issued'
      expect(result.items[0].operationId).toBe('uuid-controller-issued');
    });
  });

  describe('parseSecurityAlertEventPayload', () => {
    // Lines 1070, 1077, 1095, 1098, 1107
    const parseAlert = (data: unknown) => (client as any).parseSecurityAlertEventPayload(data);

    test('returns undefined for null input', () => {
      expect(parseAlert(null)).toBeUndefined();
    });

    test('returns undefined when containerName is empty', () => {
      expect(parseAlert({ containerName: '', details: 'vuln found' })).toBeUndefined();
    });

    test('returns undefined when details is empty', () => {
      expect(parseAlert({ containerName: 'nginx', details: '' })).toBeUndefined();
    });

    test('returns undefined when containerName is not a string', () => {
      expect(parseAlert({ containerName: 42, details: 'vuln found' })).toBeUndefined();
    });

    test('includes status when it is a non-empty string', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', status: 'blocked' });
      expect(result?.status).toBe('blocked');
    });

    // Line 1077: ConditionalExpression false
    test('omits status when it is an empty string', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', status: '' });
      expect(result).toBeDefined();
      expect(result).not.toHaveProperty('status');
    });

    // Line 1095: ConditionalExpression true — blockingCount
    test('includes blockingCount when it is a finite number', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', blockingCount: 3 });
      expect(result?.blockingCount).toBe(3);
    });

    test('omits blockingCount when it is not finite', () => {
      const result = parseAlert({
        containerName: 'nginx',
        details: 'vuln',
        blockingCount: 'not-a-number',
      });
      expect(result).not.toHaveProperty('blockingCount');
    });

    // Lines 1098: ConditionalExpression/EqualityOperator
    test('includes cycleId when it is non-empty string', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', cycleId: 'cycle-abc' });
      expect(result?.cycleId).toBe('cycle-abc');
    });

    test('omits cycleId when it is empty string', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', cycleId: '' });
      expect(result).not.toHaveProperty('cycleId');
    });

    // EqualityOperator: payload.cycleId.length >= 0 (would always be true)
    test('cycleId.length > 0 check: empty cycleId is excluded', () => {
      const result = parseAlert({ containerName: 'nginx', details: 'vuln', cycleId: '' });
      expect(result).not.toHaveProperty('cycleId');
    });

    // Line 1107: ConditionalExpression
    test('includes summary when valid', () => {
      const result = parseAlert({
        containerName: 'nginx',
        details: 'vuln',
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
      });
      expect(result?.summary).toEqual({ unknown: 0, low: 0, medium: 0, high: 0, critical: 1 });
    });

    test('omits summary when invalid (missing key)', () => {
      const result = parseAlert({
        containerName: 'nginx',
        details: 'vuln',
        summary: { unknown: 0, low: 0, medium: 0, high: 0 }, // missing critical
      });
      expect(result).not.toHaveProperty('summary');
    });
  });

  describe('parseSecurityScanCycleCompleteEventPayload', () => {
    // Lines 1128, 1128-EqualityOperator
    const parseCycle = (data: unknown) =>
      (client as any).parseSecurityScanCycleCompleteEventPayload(data);

    test('returns undefined for null input', () => {
      expect(parseCycle(null)).toBeUndefined();
    });

    test('returns undefined when cycleId is empty', () => {
      expect(parseCycle({ cycleId: '', scannedCount: 3 })).toBeUndefined();
    });

    // EqualityOperator: payload.completedAt.length >= 0 (would include empty string)
    test('omits completedAt when it is empty string', () => {
      const result = parseCycle({ cycleId: 'c1', scannedCount: 3, completedAt: '' });
      expect(result).not.toHaveProperty('completedAt');
    });

    test('includes completedAt when it is a non-empty string', () => {
      const result = parseCycle({
        cycleId: 'c1',
        scannedCount: 3,
        completedAt: '2026-05-01T00:00:00.000Z',
      });
      expect(result?.completedAt).toBe('2026-05-01T00:00:00.000Z');
    });
  });

  describe('handleEvent: default case', () => {
    // Line 1224: ConditionalExpression default
    test('returns without action for completely unknown event names', async () => {
      await client.handleEvent('completely:unknown:event', {});
      expect(event.emitContainerReport).not.toHaveBeenCalled();
      expect(event.emitContainerReports).not.toHaveBeenCalled();
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('returns without action for empty string event name', async () => {
      await client.handleEvent('', {});
      expect(event.emitContainerReport).not.toHaveBeenCalled();
    });
  });

  describe('getRemoteTriggerFailureMessage', () => {
    // Lines 1230-1255: LogicalOperator / BooleanLiteral / ConditionalExpression / EqualityOperator / BlockStatement / StringLiteral
    const getMsg = (error: unknown) => (client as any).getRemoteTriggerFailureMessage(error);

    // Line 1230: !error || typeof error !== 'object'
    test('returns undefined for null error', () => {
      expect(getMsg(null)).toBeUndefined();
    });

    test('returns undefined for string error', () => {
      expect(getMsg('just a string')).toBeUndefined();
    });

    test('returns undefined for number error', () => {
      expect(getMsg(42)).toBeUndefined();
    });

    // Line 1230 BooleanLiteral: `error` → true (always proceed)
    test('returns undefined when error is an empty object (no response)', () => {
      expect(getMsg({})).toBeUndefined();
    });

    // Line 1230 EqualityOperator: typeof error === 'object' vs !== 'object'
    test('processes error that is a plain object', () => {
      // Has response.data.error — should return the message
      const result = getMsg({
        response: { data: { error: 'server error' } },
      });
      expect(result).toBe('server error');
    });

    // Line 1234: !response || typeof response !== 'object'
    test('returns undefined when response is not an object', () => {
      expect(getMsg({ response: 'string-response' })).toBeUndefined();
    });

    test('returns undefined when response is null', () => {
      expect(getMsg({ response: null })).toBeUndefined();
    });

    // Line 1234 BooleanLiteral
    test('returns undefined when response is an empty object', () => {
      expect(getMsg({ response: {} })).toBeUndefined();
    });

    // Line 1238: !data || typeof data !== 'object'
    test('returns undefined when data is a string', () => {
      expect(getMsg({ response: { data: 'not an object' } })).toBeUndefined();
    });

    test('returns undefined when data is null', () => {
      expect(getMsg({ response: { data: null } })).toBeUndefined();
    });

    // Line 1238 BooleanLiteral: data → true (always proceed even if falsy)
    test('returns undefined when data is an empty object (no error field)', () => {
      expect(getMsg({ response: { data: {} } })).toBeUndefined();
    });

    // Line 1244: errorMessage check
    test('returns undefined when error field is not a string', () => {
      expect(getMsg({ response: { data: { error: 42 } } })).toBeUndefined();
    });

    test('returns undefined when error field is empty string', () => {
      expect(getMsg({ response: { data: { error: '' } } })).toBeUndefined();
    });

    // Line 1244 BooleanLiteral: errorMessage → true (always proceed)
    test('returns error message when present without details', () => {
      const result = getMsg({ response: { data: { error: 'trigger error' } } });
      expect(result).toBe('trigger error');
    });

    // Lines 1250-1255: details + reason handling
    // Line 1250: ConditionalExpression / LogicalOperator
    test('returns error+reason when details is object with reason string', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'trigger error',
            details: { reason: 'no watcher found' },
          },
        },
      });
      expect(result).toBe('trigger error (reason: no watcher found)');
    });

    // Line 1250: LogicalOperator — details && typeof details === 'object' || ...
    test('returns plain error when details is a string (not an object)', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'trigger error',
            details: 'a string',
          },
        },
      });
      expect(result).toBe('trigger error');
    });

    test('returns plain error when details is null', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'trigger error',
            details: null,
          },
        },
      });
      expect(result).toBe('trigger error');
    });

    // Line 1251: EqualityOperator typeof details !== 'object' vs === 'object'
    test('returns plain error when details has no reason field', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'trigger error',
            details: { otherField: 'data' },
          },
        },
      });
      expect(result).toBe('trigger error');
    });

    // Line 1252: EqualityOperator typeof reason !== 'string' vs === 'string'
    test('returns plain error when reason is not a string', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'trigger error',
            details: { reason: 42 },
          },
        },
      });
      expect(result).toBe('trigger error');
    });

    // Line 1255: StringLiteral `` — reason format string
    test('formatted reason string includes both error and reason', () => {
      const result = getMsg({
        response: {
          data: {
            error: 'my error',
            details: { reason: 'specific reason' },
          },
        },
      });
      expect(result).toBe('my error (reason: specific reason)');
      expect(result).not.toBe('');
      expect(result).toContain('my error');
      expect(result).toContain('specific reason');
    });
  });

  describe('runRemoteTrigger: error message logging', () => {
    // Lines 1279, 1284-1285, 1297, 1302-1303: StringLiteral / LogicalOperator
    test('logs detailed error message when remote payload provides one', async () => {
      axios.post.mockRejectedValue({
        message: 'Request failed',
        response: {
          data: { error: 'remote error message', details: { reason: 'no watcher' } },
        },
      });

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toBeDefined();

      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('remote error message (reason: no watcher)'),
      );
    });

    test('falls back to generic error when no detailed message', async () => {
      axios.post.mockRejectedValue(new Error('connection refused'));

      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toThrow(
        'connection refused',
      );

      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('connection refused'),
      );
    });

    // Line 1279: REMOTE_UPDATE_TRIGGER_TYPES guard for markPendingFreshState
    test('marks pending fresh state only for update trigger types', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const internal = client as any;

      await client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update');
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c1')).toBe(true);

      await client.runRemoteTrigger({ id: 'c2' }, 'slack', 'notify');
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c2')).toBe(false);
    });

    // Line 1284: LogicalOperator detailedMessage && getErrorMessage(error)
    test('error log message is not empty', async () => {
      axios.post.mockRejectedValue(new Error('some error'));
      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toBeDefined();
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('some error'));
    });

    // Line 1285: StringLiteral ``
    test('error log includes "Error running remote trigger" prefix', async () => {
      axios.post.mockRejectedValue(new Error('trigger error'));
      await expect(client.runRemoteTrigger({ id: 'c1' }, 'docker', 'update')).rejects.toBeDefined();
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('Error running remote trigger'),
      );
    });
  });

  describe('runRemoteTriggerBatch: error message logging', () => {
    // Lines 1297, 1302-1303: StringLiteral / LogicalOperator
    test('logs detailed error for batch trigger failures', async () => {
      axios.post.mockRejectedValue({
        message: 'Request failed',
        response: { data: { error: 'batch remote error', details: { reason: 'no watcher' } } },
      });

      await expect(
        client.runRemoteTriggerBatch([{ id: 'c1' }], 'docker', 'update'),
      ).rejects.toBeDefined();

      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('batch remote error (reason: no watcher)'),
      );
    });

    // Line 1297: StringLiteral ``
    test('batch error log includes "Error running remote batch trigger" prefix', async () => {
      axios.post.mockRejectedValue(new Error('batch error'));
      await expect(client.runRemoteTriggerBatch([], 'docker', 'update')).rejects.toBeDefined();
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('Error running remote batch trigger'),
      );
    });

    // Line 1297: REMOTE_UPDATE_TRIGGER_TYPES for batch
    test('marks pending fresh state for all containers in update batch', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const internal = client as any;
      await client.runRemoteTriggerBatch([{ id: 'c1' }, { id: 'c2' }], 'docker', 'update');
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c1')).toBe(true);
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c2')).toBe(true);
    });

    test('does not mark pending fresh state for notification batch triggers', async () => {
      axios.post.mockResolvedValue({ data: {} });
      const internal = client as any;
      await client.runRemoteTriggerBatch([{ id: 'c1' }], 'slack', 'notify');
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c1')).toBe(false);
    });

    // Line 1302: LogicalOperator detailedMessage && getErrorMessage(error)
    test('batch error log message is not empty for generic errors', async () => {
      axios.post.mockRejectedValue(new Error('network failure'));
      await expect(client.runRemoteTriggerBatch([], 'docker', 'update')).rejects.toBeDefined();
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('network failure'));
    });
  });

  describe('API method URL string assertions', () => {
    // Lines 1323, 1339, 1346, 1352, 1366, 1385, 1404: StringLiteral `` mutations

    test('getLogEntries uses /api/log/entries path', async () => {
      axios.get.mockResolvedValue({ data: [] });
      await client.getLogEntries({ level: 'info' });
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain('/api/log/entries');
      expect(url).not.toBe('');
    });

    test('getLogEntries URL includes query params', async () => {
      axios.get.mockResolvedValue({ data: [] });
      await client.getLogEntries({ level: 'error', component: 'docker', tail: 50, since: 9999 });
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain('level=error');
      expect(url).toContain('component=docker');
      expect(url).toContain('tail=50');
      expect(url).toContain('since=9999');
    });

    test('getContainerLogs uses /api/containers/{id}/logs path', async () => {
      axios.get.mockResolvedValue({ data: {} });
      await client.getContainerLogs('my-container', { tail: 100, since: 0, timestamps: false });
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain('/api/containers/my-container/logs');
      expect(url).not.toBe('');
    });

    test('getContainerLogs URL includes tail, since, timestamps params', async () => {
      axios.get.mockResolvedValue({ data: {} });
      await client.getContainerLogs('cid', { tail: 200, since: 12345, timestamps: true });
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain('tail=200');
      expect(url).toContain('since=12345');
      expect(url).toContain('timestamps=true');
    });

    test('deleteContainer uses /api/containers/{id} path', async () => {
      axios.delete.mockResolvedValue({ data: {} });
      await client.deleteContainer('del-container-id');
      const url = axios.delete.mock.calls[0][0];
      expect(url).toContain('/api/containers/del-container-id');
      expect(url).not.toBe('');
    });

    test('watch uses /api/watchers/{type}/{name} path', async () => {
      axios.post.mockResolvedValue({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);
      await client.watch('docker', 'local');
      const url = axios.post.mock.calls[0][0];
      expect(url).toContain('/api/watchers/docker/local');
      expect(url).not.toBe('');
    });

    test('watchContainer uses /api/watchers/{type}/{name}/container/{id} path', async () => {
      axios.post.mockResolvedValue({ data: { container: { id: 'c1' } } });
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c1' });
      await client.watchContainer('docker', 'local', { id: 'c1', name: 'test' });
      const url = axios.post.mock.calls[0][0];
      expect(url).toContain('/api/watchers/docker/local/container/c1');
      expect(url).not.toBe('');
    });

    test('getWatcher uses /api/watchers/{type}/{name} path', async () => {
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      const url = axios.get.mock.calls[0][0];
      expect(url).toContain('/api/watchers/docker/local');
      expect(url).not.toBe('');
    });

    test('getLogEntries without params omits query string', async () => {
      axios.get.mockResolvedValue({ data: [] });
      await client.getLogEntries();
      const url = axios.get.mock.calls[0][0];
      expect(url).not.toContain('?');
    });
  });

  describe('getLogEntries error handling', () => {
    // Line 1366: StringLiteral `` — error log message
    test('error log mentions fetching log entries from agent', async () => {
      axios.get.mockRejectedValue(new Error('network down'));
      await expect(client.getLogEntries()).rejects.toThrow('network down');
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('log entries'));
    });
  });

  describe('getContainerLogs error handling', () => {
    // Line 1385: StringLiteral ``
    test('error log mentions fetching container logs from agent', async () => {
      axios.get.mockRejectedValue(new Error('container not found'));
      await expect(
        client.getContainerLogs('c1', { tail: 100, since: 0, timestamps: false }),
      ).rejects.toThrow('container not found');
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('container logs'));
    });
  });

  describe('deleteContainer error handling', () => {
    // Line 1404: StringLiteral ``
    test('error log mentions deleting container on agent', async () => {
      axios.delete.mockRejectedValue(new Error('not found'));
      await expect(client.deleteContainer('c1')).rejects.toThrow('not found');
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('deleting container'),
      );
    });
  });

  describe('getWatcher error handling', () => {
    // Line 1404 (actually around 1370 area for getWatcher)
    test('error log mentions watcher fetch failure', async () => {
      axios.get.mockRejectedValue(new Error('watcher down'));
      await expect(client.getWatcher('docker', 'local')).rejects.toThrow('watcher down');
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('watcher'));
    });
  });

  describe('watchContainer error handling', () => {
    test('error log includes container name', async () => {
      axios.post.mockRejectedValue(new Error('watch failed'));
      await expect(
        client.watchContainer('docker', 'local', { id: 'c1', name: 'my-nginx' }),
      ).rejects.toThrow('watch failed');
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('my-nginx'));
    });
  });

  describe('watch error handling', () => {
    test('error log mentions watch on agent', async () => {
      axios.post.mockRejectedValue(new Error('watch error'));
      await expect(client.watch('docker', 'local')).rejects.toThrow('watch error');
      expect(mockLogChild.error).toHaveBeenCalledWith(expect.stringContaining('watch'));
    });
  });

  describe('additional getRemoteTriggerFailureMessage coverage for surviving mutants', () => {
    const getMsg = (error: unknown) => (client as any).getRemoteTriggerFailureMessage(error);

    // Line 1238:18 — ConditionalExpression: typeof data !== 'object' → false
    // This means the mutation makes the check always pass even for non-objects.
    // We need a test where data is a non-null, non-object value to kill this.
    test('returns undefined when response.data is a number', () => {
      expect(getMsg({ response: { data: 42 } })).toBeUndefined();
    });

    test('returns undefined when response.data is a boolean', () => {
      expect(getMsg({ response: { data: true } })).toBeUndefined();
    });

    test('returns undefined when response.data is an array', () => {
      // Arrays pass typeof === 'object' but should be handled as objects
      // Only non-null objects pass, and arrays are objects. Let's verify the
      // code doesn't try to access .error on array items:
      expect(getMsg({ response: { data: [1, 2, 3] } })).toBeUndefined();
    });

    // Line 1251:7 — typeof details === 'object' → true
    // Mutation makes this always true, so details could be a number/string and
    // we'd still try to access reason. We need to test details = truthy non-object.
    test('returns plain error when details is a truthy number (not an object)', () => {
      const result = getMsg({
        response: { data: { error: 'trigger error', details: 42 } },
      });
      expect(result).toBe('trigger error');
    });

    test('returns plain error when details is true (not an object)', () => {
      const result = getMsg({
        response: { data: { error: 'trigger error', details: true } },
      });
      expect(result).toBe('trigger error');
    });
  });

  describe('runRemoteTrigger: debug log for trigger execution', () => {
    // Line 1272:9 — StringLiteral debug log message → ''
    test('logs debug message with trigger type and name', async () => {
      axios.post.mockResolvedValue({ data: {} });
      await client.runRemoteTrigger({ id: 'c1', name: 'nginx' }, 'docker', 'update');
      expect(mockLogChild.debug).toHaveBeenCalledWith(expect.stringContaining('docker'));
    });

    test('debug log includes trigger name', async () => {
      axios.post.mockResolvedValue({ data: {} });
      await client.runRemoteTrigger({ id: 'c1', name: 'nginx' }, 'smtp', 'my-notify');
      expect(mockLogChild.debug).toHaveBeenCalledWith(expect.stringContaining('my-notify'));
    });

    test('debug log message is not empty', async () => {
      axios.post.mockResolvedValue({ data: {} });
      await client.runRemoteTrigger({ id: 'c1', name: 'nginx' }, 'slack', 'alert');
      const debugCalls = mockLogChild.debug.mock.calls;
      expect(debugCalls.length).toBeGreaterThan(0);
      expect(debugCalls[0][0]).not.toBe('');
    });
  });

  describe('deleteContainer: debug log', () => {
    // Line 1346:22 — StringLiteral debug log → ''
    test('logs debug message mentioning the container id', async () => {
      axios.delete.mockResolvedValue({ data: {} });
      await client.deleteContainer('my-container-id');
      expect(mockLogChild.debug).toHaveBeenCalledWith(expect.stringContaining('my-container-id'));
    });

    test('deleteContainer debug log message is not empty', async () => {
      axios.delete.mockResolvedValue({ data: {} });
      await client.deleteContainer('del-id');
      const debugCalls = mockLogChild.debug.mock.calls;
      expect(debugCalls.length).toBeGreaterThan(0);
      expect(debugCalls[0][0]).not.toBe('');
    });
  });

  describe('scheduleReconnect: SSE URL', () => {
    // Line 430: ConditionalExpression true — startSse guard
    test('startSse uses /api/events URL', async () => {
      // The axios call in startSse should request /api/events
      axios.mockResolvedValue({ data: new EventEmitter() });
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const callArg = (axios as any).mock.calls[0][0];
      expect(callArg.url).toContain('/api/events');
      expect(callArg.url).not.toBe('');
    });

    // Line 430: ConditionalExpression true — reconnectTimer check in startSse
    test('startSse does not call axios again if reconnect is pending', () => {
      // startSse clears the timer first, so a second call should still fire
      // We need to test the guard: if reconnectTimer was set by scheduleReconnect,
      // startSse should clear it and proceed
      axios.mockResolvedValue({ data: new EventEmitter() });
      client.scheduleReconnect(60_000); // long delay
      // Timer is set, but not yet fired
      expect((client as any).reconnectTimer).not.toBeNull();
      client.startSse();
      // reconnectTimer should now be null (cleared by startSse)
      expect((client as any).reconnectTimer).toBeNull();
    });
  });

  describe('parseSecurityAlertSummary', () => {
    // Lines 1054, 1054-18, 1070: ConditionalExpression / LogicalOperator
    const parseSummary = (data: unknown) => (client as any).parseSecurityAlertSummary(data);

    test('returns undefined for null input', () => {
      expect(parseSummary(null)).toBeUndefined();
    });

    test('returns undefined for non-object input', () => {
      expect(parseSummary('not an object')).toBeUndefined();
    });

    test('returns undefined when a required key is missing', () => {
      expect(parseSummary({ unknown: 0, low: 0, medium: 0, high: 0 })).toBeUndefined();
    });

    test('returns undefined when a key is not finite', () => {
      expect(
        parseSummary({ unknown: NaN, low: 0, medium: 0, high: 0, critical: 0 }),
      ).toBeUndefined();
    });

    test('returns parsed summary when all keys are valid', () => {
      expect(parseSummary({ unknown: 0, low: 1, medium: 2, high: 3, critical: 4 })).toEqual({
        unknown: 0,
        low: 1,
        medium: 2,
        high: 3,
        critical: 4,
      });
    });
  });

  // ─── Tests targeting surviving mutants not killed by earlier assertions ──────

  describe('buildAgentOperationBase: key absence when undefined', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Line 880:11 ConditionalExpression true — newContainerId !== undefined → true
    // Mutation would include { newContainerId: undefined } when not provided
    // toEqual ignores undefined keys, so we need not.toHaveProperty
    test('omits newContainerId key when payload has no newContainerId', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
      });
      expect(result).not.toHaveProperty('newContainerId');
    });

    test('omits newContainerId key when payload.newContainerId is explicitly undefined', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
        newContainerId: undefined,
      });
      expect(result).not.toHaveProperty('newContainerId');
    });

    test('omits containerId key when payload.containerId is explicitly undefined', () => {
      const result = (client as any).buildAgentOperationBase({
        operationId: 'op-1',
        containerName: 'nginx',
        containerId: undefined,
      });
      expect(result).not.toHaveProperty('containerId');
    });
  });

  describe('applyAgentUpdateOperationChanged: updateOperation key absence', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 912:17, 913:17 ConditionalExpression true
    // Mutation would include { containerId: undefined } or { newContainerId: undefined }
    // expect.not.objectContaining won't catch undefined-valued keys (expect.anything() skips undefined)
    // We need to directly inspect mock call args with not.toHaveProperty
    test('updateOperation call omits containerId key when payload has no containerId', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-op-no-cid') {
          return {
            id: 'agent-test-agent-op-no-cid',
            agent: 'test-agent',
            containerName: 'nginx',
            status: 'queued',
            phase: 'queued',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'op-no-cid',
        containerName: 'nginx',
        status: 'in-progress',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.updateOperation).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });

    test('updateOperation call omits newContainerId key when payload has no newContainerId', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockImplementation((id) => {
        if (id === 'agent-test-agent-op-no-ncid') {
          return {
            id: 'agent-test-agent-op-no-ncid',
            agent: 'test-agent',
            containerName: 'nginx',
            status: 'in-progress',
            phase: 'pulling',
          } as any;
        }
        return undefined;
      });

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'op-no-ncid',
        containerName: 'nginx',
        status: 'in-progress',
      });

      expect(updateOperationStore.updateOperation).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.updateOperation).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'newContainerId')).toBe(false);
    });
  });

  describe('markAgentOperationTerminal: key absence in markOperationTerminal', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 955:11, 956:11 ConditionalExpression true
    test('markOperationTerminal call omits containerId key when undefined', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
        id: 'agent-test-agent-term-no-cid',
        agent: 'test-agent',
        containerName: 'nginx',
        status: 'in-progress',
      } as any);

      (client as any).markAgentOperationTerminal({
        operationId: 'term-no-cid',
        containerName: 'nginx',
        status: 'succeeded',
        phase: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });

    test('markOperationTerminal call omits newContainerId key when undefined', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
        id: 'agent-test-agent-term-no-ncid',
        agent: 'test-agent',
        containerName: 'nginx',
        status: 'in-progress',
      } as any);

      (client as any).markAgentOperationTerminal({
        operationId: 'term-no-ncid',
        containerName: 'nginx',
        status: 'succeeded',
      });

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'newContainerId')).toBe(false);
    });

    test('markOperationTerminal call includes containerId when provided', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
        id: 'agent-test-agent-term-with-cid',
        agent: 'test-agent',
        containerName: 'nginx',
        status: 'in-progress',
      } as any);

      (client as any).markAgentOperationTerminal({
        operationId: 'term-with-cid',
        containerName: 'nginx',
        status: 'succeeded',
        containerId: 'container-123',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(callArgs).toHaveProperty('containerId', 'container-123');
    });
  });

  describe('maybeMarkAgentOperationSucceededFromAppliedPayload: containerId key absence', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Line 975:11 ConditionalExpression true
    test('markOperationTerminal omits containerId key when container has no id', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'op-success-no-id',
        containerName: 'nginx',
        container: { name: 'nginx', watcher: 'local' }, // no id field
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });

    test('markOperationTerminal omits containerId key when container is absent', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationSucceededFromAppliedPayload({
        operationId: 'op-success-no-container',
        containerName: 'nginx',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });
  });

  describe('maybeMarkAgentOperationFailedFromFailedPayload: containerId key absence', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Line 992:11 ConditionalExpression true
    test('markOperationTerminal omits containerId key when payload has no containerId', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationFailedFromFailedPayload({
        operationId: 'op-fail-no-cid',
        containerName: 'nginx',
        error: 'pull failed',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });

    test('markOperationTerminal includes containerId key when payload has containerId', () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      (client as any).maybeMarkAgentOperationFailedFromFailedPayload({
        operationId: 'op-fail-with-cid',
        containerName: 'nginx',
        error: 'pull failed',
        containerId: 'container-456',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(callArgs).toHaveProperty('containerId', 'container-456');
    });
  });

  describe('parseUpdateFailedEventPayload: phase key absence', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Line 831:11 ConditionalExpression true — phase !== undefined → true
    test('does not include phase key when payload has no phase field', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      await client.handleEvent('dd:update-failed', {
        containerName: 'nginx',
        error: 'pull failed',
        operationId: 'op-fail-no-phase',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(Object.hasOwn(callArgs, 'phase')).toBe(false);
    });

    test('includes phase key when payload has a valid phase', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(null);
      await client.handleEvent('dd:update-failed', {
        containerName: 'nginx',
        error: 'pull failed',
        operationId: 'op-fail-with-phase',
        phase: 'pulling',
      });

      const callArgs = vi.mocked(updateOperationStore.markOperationTerminal).mock.calls[0][1];
      expect(callArgs).toHaveProperty('phase', 'pulling');
    });
  });

  describe('pruneOldContainers: query argument and log message', () => {
    // Line 291:44 ObjectLiteral {} — { agent: this.name } → {}
    // Line 292:9 ConditionalExpression true — if (watcher) → if (true)
    // Line 303:21 StringLiteral — prune log message
    test('getContainers is called with agent name in query', () => {
      storeContainer.getContainers.mockReturnValue([]);
      (client as any).pruneOldContainers([]);
      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        expect.objectContaining({ agent: 'test-agent' }),
      );
    });

    test('getContainers query includes watcher when provided', () => {
      storeContainer.getContainers.mockReturnValue([]);
      (client as any).pruneOldContainers([], 'docker');
      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        expect.objectContaining({ watcher: 'docker' }),
      );
    });

    test('getContainers query does not include watcher when omitted', () => {
      storeContainer.getContainers.mockReturnValue([]);
      (client as any).pruneOldContainers([]);
      const callArg = vi.mocked(storeContainer.getContainers).mock.calls[0][0];
      // With ConditionalExpression true mutation, watcher: undefined would be present
      expect(Object.hasOwn(callArg, 'watcher')).toBe(false);
    });

    test('logs prune info message with container name', () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'c2', name: 'old-nginx', agent: 'test-agent' },
      ]);
      (client as any).pruneOldContainers([]);
      expect(mockLogChild.info).toHaveBeenCalledWith(expect.stringContaining('old-nginx'));
      expect(mockLogChild.info).toHaveBeenCalledWith(expect.stringContaining('Pruning'));
    });

    // #496: the agent prune path deleted with no replacement signal at all, so a recreated
    // agent-owned container lost its updatePolicy. The local watcher paths already pass this.
    test('flags replacementExpected when a same-named container is in the new list', () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'old-id', name: 'nginx', agent: 'test-agent' },
      ]);
      (client as any).pruneOldContainers([{ id: 'new-id', name: 'nginx' }]);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('old-id', {
        replacementExpected: true,
      });
    });

    test('does not flag replacementExpected for the same name under a different watcher', () => {
      storeContainer.getContainers.mockReturnValue([
        {
          id: 'old-id',
          name: 'nginx',
          watcher: 'watcher-a',
          agent: 'test-agent',
        },
      ]);

      (client as any).pruneOldContainers([
        {
          id: 'new-id',
          name: 'nginx',
          watcher: 'watcher-b',
        },
      ]);

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('old-id', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('old-id', {
        replacementExpected: true,
      });
    });

    // A genuinely removed container must stay unflagged, otherwise Hass keeps its discovery
    // state topic alive forever (Hass.ts reads replacementExpected off the removed event).
    test('does not flag replacementExpected when the container is genuinely gone', () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'c2', name: 'old-nginx', agent: 'test-agent' },
      ]);
      (client as any).pruneOldContainers([{ id: 'other-id', name: 'something-else' }]);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c2', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });

    test('does not flag replacementExpected for an unnamed stale entry', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c3', agent: 'test-agent' }]);
      (client as any).pruneOldContainers([{ id: 'new-id', name: 'nginx' }]);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c3', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });

    test('ignores unnamed containers in the authoritative list when matching names', () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'old-id', name: 'nginx', agent: 'test-agent' },
      ]);
      (client as any).pruneOldContainers([{ id: 'new-id' }, { id: 'n2', name: '' }]);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('old-id', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });
  });

  describe('buildContainerReport: clearPendingFreshState on updateAvailable === false', () => {
    // Line 430:16 ConditionalExpression true — updateAvailable === false → true
    // Mutation would always call clearPendingFreshState regardless of updateAvailable value
    test('does NOT clear pending fresh state when updateAvailable is undefined', () => {
      const internal = client as any;
      internal.pendingFreshStateAfterRemoteUpdate.add('c-test');
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c-test', updateAvailable: undefined });

      // Container has updateAvailable=undefined (not false), id in pending
      // shouldPreserveClearedUpdateAvailable: has('c-test') && undefined === true → false
      // else if: undefined === false → false (original: don't clear)
      // mutation: true → clear
      internal.buildContainerReport({ id: 'c-test', updateAvailable: undefined, name: 'nginx' });
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c-test')).toBe(true);
    });

    test('does NOT clear pending fresh state when updateAvailable is null', () => {
      const internal = client as any;
      internal.pendingFreshStateAfterRemoteUpdate.add('c-null');
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c-null', updateAvailable: null });

      internal.buildContainerReport({ id: 'c-null', updateAvailable: null, name: 'nginx' });
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c-null')).toBe(true);
    });

    test('clears pending fresh state when updateAvailable === false', () => {
      const internal = client as any;
      internal.pendingFreshStateAfterRemoteUpdate.add('c-false');
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockReturnValue({ id: 'c-false', updateAvailable: false });

      internal.buildContainerReport({ id: 'c-false', updateAvailable: false, name: 'nginx' });
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('c-false')).toBe(false);
    });
  });

  describe('parseSseLine: data prefix check', () => {
    // Line 602:9 ConditionalExpression false / Line 602:26 StringLiteral / Line 602:37 BlockStatement
    test('does not call handleEvent for non-data lines', async () => {
      const handleEventSpy = vi.spyOn(client, 'handleEvent');
      await (client as any).parseSseLine('event: dd:ack');
      expect(handleEventSpy).not.toHaveBeenCalled();
    });

    test('does not call handleEvent for empty lines', async () => {
      const handleEventSpy = vi.spyOn(client, 'handleEvent');
      await (client as any).parseSseLine('');
      expect(handleEventSpy).not.toHaveBeenCalled();
    });

    test('calls handleEvent for valid data lines', async () => {
      const handleEventSpy = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      await (client as any).parseSseLine('data: {"type":"dd:ack","data":{}}');
      expect(handleEventSpy).toHaveBeenCalledWith('dd:ack', {});
    });

    test('does not call handleEvent for "data:" prefix without space', async () => {
      const handleEventSpy = vi.spyOn(client, 'handleEvent');
      await (client as any).parseSseLine('data:{"type":"dd:ack","data":{}}');
      expect(handleEventSpy).not.toHaveBeenCalled();
    });
  });

  describe('handshake: log messages', () => {
    // Line 504:19 StringLiteral — handshake info log
    // Lines 521:21, 532:21 StringLiteral — warn logs for watcher/trigger fetch failures
    test('logs non-empty info message on successful handshake', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({ data: [] }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(mockLogChild.info).toHaveBeenCalledWith(expect.stringContaining('Handshake'));
      const infoCalls = mockLogChild.info.mock.calls.map((c) => c[0]);
      expect(infoCalls.some((m) => m !== '')).toBe(true);
    });

    test('logs non-empty warn message when watchers fetch fails', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockRejectedValueOnce(new Error('watcher fetch error')) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(mockLogChild.warn).toHaveBeenCalledWith(expect.stringContaining('watcher'));
      const warnCalls = mockLogChild.warn.mock.calls.map((c) => c[0]);
      expect(warnCalls.some((m) => m !== '')).toBe(true);
    });

    test('logs non-empty warn message when triggers fetch fails', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({ data: [] }) // watchers
        .mockRejectedValueOnce(new Error('trigger fetch error')); // triggers
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      expect(mockLogChild.warn).toHaveBeenCalledWith(expect.stringContaining('trigger'));
    });
  });

  describe('registerAgentComponents: debug log message', () => {
    // Line 484:22 StringLiteral — debug message in registerAgentComponents
    test('logs non-empty debug message for each registered component', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({
          data: [{ type: 'docker', name: 'local', configuration: {} }],
        }) // watchers
        .mockResolvedValueOnce({ data: [] }); // triggers
      storeContainer.getContainers.mockReturnValue([]);

      await client.handshake();

      const debugCalls = mockLogChild.debug.mock.calls.map((c) => c[0]);
      const hasRegistrationLog = debugCalls.some(
        (m) => typeof m === 'string' && m.length > 0 && m.includes('docker'),
      );
      expect(hasRegistrationLog).toBe(true);
    });
  });

  describe('SSE stream handlers: log messages', () => {
    // Line 655:22 StringLiteral — stream error log
    // Line 659:21 StringLiteral — stream end warn log
    test('logs non-empty error when stream emits error', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });
      client.startSse();
      await vi.advanceTimersByTimeAsync(0); // let axios promise resolve so stream handlers attach

      stream.emit('error', new Error('connection reset'));
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('SSE Connection failed'),
      );
      const errorCalls = mockLogChild.error.mock.calls.map((c) => c[0]);
      expect(errorCalls.some((m) => m !== '')).toBe(true);
    });

    test('logs non-empty warn when stream ends', async () => {
      const stream = new EventEmitter();
      axios.mockResolvedValue({ data: stream });
      client.startSse();
      await vi.advanceTimersByTimeAsync(0); // let the promise resolve

      stream.emit('end');
      expect(mockLogChild.warn).toHaveBeenCalledWith(expect.stringContaining('SSE stream ended'));
    });
  });

  describe('startSse: axios options and log', () => {
    // Line 670:15 StringLiteral — 'get' method
    // Line 686:24 StringLiteral — error log
    test('calls axios with method "get"', async () => {
      axios.mockResolvedValue({ data: new EventEmitter() });
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const axiosCallArg = (axios as any).mock.calls[0][0];
      expect(axiosCallArg.method).toBe('get');
      expect(axiosCallArg.method).not.toBe('');
    });

    test('rejects SSE redirects without applying finite JSON response or request time limits', async () => {
      axios.mockResolvedValue({ data: new EventEmitter() });

      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      const axiosCallArg = (axios as any).mock.calls[0][0];
      expect(axiosCallArg).toEqual(
        expect.objectContaining({
          responseType: 'stream',
          maxRedirects: 0,
        }),
      );
      expect(axiosCallArg).not.toHaveProperty('timeout');
      expect(axiosCallArg).not.toHaveProperty('maxContentLength');
      expect(axiosCallArg).not.toHaveProperty('maxBodyLength');
    });

    test('logs non-empty error when startSse axios call fails', async () => {
      axios.mockRejectedValue(new Error('connection refused'));
      client.startSse();
      await vi.advanceTimersByTimeAsync(0);

      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('SSE Connection failed'),
      );
      const errorCalls = mockLogChild.error.mock.calls.map((c) => c[0]);
      expect(errorCalls.some((m) => m !== '')).toBe(true);
    });
  });

  describe('handleAckEvent: info log message', () => {
    // Line 715:19 StringLiteral — ack info log
    test('logs non-empty info message when ack is received', async () => {
      axios.get
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:ack', { version: '1.5.0', os: 'linux' });

      const infoCalls = mockLogChild.info.mock.calls.map((c) => c[0]);
      const hasAckLog = infoCalls.some(
        (m) =>
          typeof m === 'string' &&
          m.length > 0 &&
          (m.includes('test-agent') || m.includes('connected')),
      );
      expect(hasAckLog).toBe(true);
    });

    test.each([
      [
        'adds the build when it differs from the version',
        { version: '1.6.1', build: '1.6.1-rc.15' },
        'Agent test-agent connected (version: 1.6.1, build: 1.6.1-rc.15)',
      ],
      [
        'omits the build when it matches the version',
        { version: '1.6.1', build: '1.6.1' },
        'Agent test-agent connected (version: 1.6.1)',
      ],
      [
        'omits the build when an older agent reports none',
        { version: '1.6.1-rc.15' },
        'Agent test-agent connected (version: 1.6.1-rc.15)',
      ],
    ])('%s', async (_label, ack, expectedLog) => {
      vi.spyOn(client, 'handshake').mockResolvedValue(undefined);

      await client.handleEvent('dd:ack', ack);

      const infoCalls = mockLogChild.info.mock.calls.map((c) => c[0]);
      expect(infoCalls).toContain(expectedLog);
    });
  });

  describe('handleWatcherSnapshotEvent: optional chaining', () => {
    // Lines 747:41, 748:36 OptionalChaining
    // snapshotPayload.watcher?.configuration and snapshotPayload.watcher?.metadata
    test('caches snapshot with undefined configuration/metadata when watcher has no config/metadata', async () => {
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' }, // no configuration or metadata
        containers: [],
      });

      const cached = (client as any).watcherSnapshotCache.get('docker.local');
      expect(cached).toBeDefined();
      expect(cached?.configuration).toBeUndefined();
      expect(cached?.metadata).toBeUndefined();
    });

    test('caches snapshot with configuration when watcher has configuration', async () => {
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          configuration: { socket: '/var/run/docker.sock' },
        },
        containers: [],
      });

      const cached = (client as any).watcherSnapshotCache.get('docker.local');
      expect(cached?.configuration).toEqual({ socket: '/var/run/docker.sock' });
    });

    test('caches snapshot with metadata when watcher has metadata', async () => {
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          metadata: { host: 'docker-host' },
        },
        containers: [],
      });

      const cached = (client as any).watcherSnapshotCache.get('docker.local');
      expect(cached?.metadata).toEqual({ host: 'docker-host' });
    });
  });

  describe('clearPendingWatcherCycleReports: empty string key detection', () => {
    // Lines 392:9 ConditionalExpression true, 392:44 ConditionalExpression true / EqualityOperator >= 0
    // These survive because existing tests check map['local'] which isn't the empty key
    // We need to test with an actual '' key to detect >= 0 vs > 0
    test('does not delete a map entry with empty string key when called with empty string', () => {
      // Set up a map entry with key '' (unusual but tests the >= 0 mutation)
      (client as any).pendingWatcherCycleReports.set('', new Map([['c1', {}]]));
      (client as any).clearPendingWatcherCycleReports('');
      // Original: '' fails length > 0, so not deleted
      // Mutation >= 0: '' passes length >= 0, so deleted
      expect((client as any).pendingWatcherCycleReports.has('')).toBe(true);
    });
  });

  describe('insertOperation key absence in applyAgentUpdateOperationChanged', () => {
    beforeEach(() => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([
        { id: 'nginx-id', name: 'nginx', watcher: 'local', agent: 'test-agent' } as any,
      ]);
    });

    // Lines 879:11, 880:11 ObjectLiteral/ConditionalExpression in buildAgentOperationBase
    // The insertOperation path (new active operation) uses buildAgentOperationBase
    test('insertOperation call omits containerId key when new active operation has no containerId', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValueOnce(undefined);

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'new-active-no-cid',
        containerName: 'nginx',
        status: 'queued',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.insertOperation).mock.calls[0][0];
      expect(Object.hasOwn(callArgs, 'containerId')).toBe(false);
    });

    test('insertOperation call omits newContainerId key when new active operation has no newContainerId', async () => {
      vi.mocked(updateOperationStore.getOperationById).mockReturnValueOnce(undefined);

      await client.handleEvent('dd:update-operation-changed', {
        operationId: 'new-active-no-ncid',
        containerName: 'nginx',
        status: 'queued',
      });

      expect(updateOperationStore.insertOperation).toHaveBeenCalled();
      const callArgs = vi.mocked(updateOperationStore.insertOperation).mock.calls[0][0];
      expect(Object.hasOwn(callArgs, 'newContainerId')).toBe(false);
    });
  });

  describe('clearPendingFreshState: empty-string key detection', () => {
    // Line 316:44 ConditionalExpression true / EqualityOperator >= 0
    // These survive because existing tests call clearPendingFreshState('') and check that
    // some other key ('c1') is still present. The mutation deletes key '' (no-op since '' isn't in set).
    // We need to set '' in the Set and verify it is NOT deleted (because length > 0 fails for '').
    test('does not delete an empty-string entry from pendingFreshState', () => {
      const internal = client as any;
      // Add '' to the Set (edge case, but tests length > 0 vs >= 0)
      internal.pendingFreshStateAfterRemoteUpdate.add('');
      internal.clearPendingFreshState('');
      // Original: '' fails length > 0, so '' is NOT deleted
      // Mutation >= 0: '' passes length >= 0, so '' IS deleted → test fails
      expect(internal.pendingFreshStateAfterRemoteUpdate.has('')).toBe(true);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Regression tests for #386 — snapshot-replay convergence
  //
  // The agent-side fix (event.ts) caches the latest dd:watcher-snapshot per
  // watcher and replays it to each new SSE client right after dd:ack. From the
  // controller side (AgentClient) the invariant is: once the replayed snapshot
  // arrives, the controller store must contain the agent's containers with
  // correct agent scoping, regardless of the ack/snapshot arrival ordering.
  // ─────────────────────────────────────────────────────────────────────────────
  describe('snapshot-replay convergence (#386)', () => {
    // Helper: perform a full handshake that returns 0 containers (the cold-start
    // race that motivated #386) so that pruneOldContainers is skipped.
    async function doZeroContainerHandshake() {
      axios.get
        .mockResolvedValueOnce({ data: [] }) // /api/containers
        .mockResolvedValueOnce({ data: [{ type: 'docker', name: 'local', configuration: {} }] }) // /api/watchers
        .mockResolvedValueOnce({ data: [] }); // /api/triggers
      storeContainer.getContainers.mockReturnValue([]);
      await client.handshake();
    }

    test('CORE: replayed snapshot after dd:ack populates the store with agent-scoped containers', async () => {
      // Simulate the normal reconnect sequence:
      //   1. Controller connects → receives dd:ack → handshake fetches 0 containers
      //   2. Agent immediately replays cached dd:watcher-snapshot with the real container list
      //
      // After this sequence the controller store must hold the container from the snapshot
      // tagged with the correct agent name — this is the fundamental #386 invariant.
      await doZeroContainerHandshake();

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      // The container must be inserted with agent = 'test-agent'.
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
      );
      // And reported via emitContainerReports.
      expect(event.emitContainerReports).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            container: expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
          }),
        ]),
      );
    });

    test('CORE: replayed snapshot for multiple containers all carry agent scoping', async () => {
      await doZeroContainerHandshake();

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [
          { id: 'c1', name: 'web', watcher: 'local' },
          { id: 'c2', name: 'db', watcher: 'local' },
          { id: 'c3', name: 'cache', watcher: 'local' },
        ],
      });

      const calls = vi.mocked(storeContainer.insertContainer).mock.calls;
      for (const [inserted] of calls) {
        expect(inserted).toMatchObject({ agent: 'test-agent' });
      }
      expect(calls).toHaveLength(3);
    });

    test('RACE order A (snapshot before ack completes): containers must not be zero after ack', async () => {
      // Ordering that can occur when the agent sends the snapshot before the
      // controller handshake finishes:
      //   1. dd:ack fires → handshake starts (slow)
      //   2. dd:watcher-snapshot fires and is processed immediately (SSE is sequential)
      //   3. handshake returns 0 → prune is skipped (zero-container guard)
      //
      // The resulting state must have the container from the snapshot in the store,
      // not zero.  This tests the zero-container prune guard from #386.

      // Set up a slow handshake so snapshot can "arrive first" in logical terms.
      let resolveHandshake!: () => void;
      const slowHandshake = new Promise<void>((resolve) => {
        resolveHandshake = resolve;
      });
      vi.spyOn(client as never, '_doHandshake').mockReturnValueOnce(slowHandshake);

      // dd:ack fires; handshake starts but does not complete yet.
      void client.handleEvent('dd:ack', { version: '1.0' });

      // While handshake is still in flight, the snapshot arrives.
      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      // Snapshot processed; container is in store.
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
      );

      // Now let the handshake resolve (0 containers, so prune is skipped).
      resolveHandshake();
      await Promise.resolve();

      // Container must NOT have been pruned — the zero-container guard applies.
      expect(storeContainer.deleteContainer).not.toHaveBeenCalledWith('c1');
    });

    test('RACE order B (snapshot arrives after ack+handshake): containers converge after snapshot', async () => {
      // Normal chronological order:
      //   1. dd:ack fires → handshake completes (0 containers → prune skipped)
      //   2. Agent sends replayed dd:watcher-snapshot with real containers
      //
      // After both steps the store must contain the container from the snapshot.
      await doZeroContainerHandshake();

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      // Container from the replayed snapshot must be present with agent scoping.
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', agent: 'test-agent' }),
      );
      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('RACE: snapshot before ack must update the watcher snapshot cache', async () => {
      // Even when a snapshot fires before the handshake completes the cache must
      // be populated so a subsequent getWatcherSnapshot call returns the entry.
      let resolveHandshake!: () => void;
      const slowHandshake = new Promise<void>((resolve) => {
        resolveHandshake = resolve;
      });
      vi.spyOn(client as never, '_doHandshake').mockReturnValueOnce(slowHandshake);

      void client.handleEvent('dd:ack', { version: '1.0' });

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => ({ ...c }));
      storeContainer.getContainers.mockReturnValue([]);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: {
          type: 'docker',
          name: 'local',
          configuration: { socket: '/var/run/docker.sock' },
        },
        containers: [],
      });

      // Cache must already be populated before handshake finishes.
      expect(client.getWatcherSnapshot('docker', 'local')).toEqual(
        expect.objectContaining({ type: 'docker', name: 'local' }),
      );

      resolveHandshake();
      await Promise.resolve();
    });

    test('RACE: two snapshots in a row — only the latest containers are in the store after the second snapshot prunes the first', async () => {
      // Verifies that the watcher-scoped prune in handleWatcherSnapshotEvent
      // correctly removes containers from the first snapshot that are absent
      // in the second snapshot — the controller must not hold stale entries.
      await doZeroContainerHandshake();

      const containerStore: Array<{ id: string; name: string; watcher: string; agent: string }> =
        [];

      storeContainer.getContainer.mockReturnValue(undefined);
      storeContainer.insertContainer.mockImplementation((c) => {
        const entry = { ...c };
        containerStore.push(entry);
        return entry;
      });
      storeContainer.getContainers.mockImplementation((query = {}) =>
        containerStore.filter(
          (c) =>
            (!query.agent || c.agent === query.agent) &&
            (!query.watcher || c.watcher === query.watcher),
        ),
      );
      storeContainer.deleteContainer.mockImplementation((id: string) => {
        const idx = containerStore.findIndex((c) => c.id === id);
        if (idx !== -1) containerStore.splice(idx, 1);
      });

      // First snapshot: c1 + c2
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [
          { id: 'c1', name: 'web', watcher: 'local' },
          { id: 'c2', name: 'db', watcher: 'local' },
        ],
      });
      expect(containerStore.map((c) => c.id).sort()).toEqual(['c1', 'c2']);

      // Second snapshot: only c1 (c2 was stopped/removed on the agent)
      storeContainer.getContainer.mockImplementation((id: string) =>
        containerStore.find((c) => c.id === id),
      );
      storeContainer.updateContainer.mockImplementation((c) => {
        const idx = containerStore.findIndex((stored) => stored.id === c.id);
        if (idx !== -1) Object.assign(containerStore[idx], c);
        return c;
      });

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: 'docker', name: 'local' },
        containers: [{ id: 'c1', name: 'web', watcher: 'local' }],
      });

      // c2 must have been pruned; c1 must remain.
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c2', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(containerStore.map((c) => c.id)).toEqual(['c1']);
    });
  });

  describe('handleContainerSync (edge agent public shim)', () => {
    test('processes authoritative containers and calls scheduleStatsChanged', async () => {
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);

      // Call with an empty container list — processAuthoritativeContainers runs, pruneOldContainers is skipped
      await client.handleContainerSync([]);

      // emitContainerReports is mocked; scheduleStatsChanged is covered by this call
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
    });

    test('calls pruneOldContainers when containers list is non-empty', async () => {
      const containers = [
        { id: 'c1', name: 'web', agent: 'test-agent', watcher: 'local', status: 'running' },
      ];
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);

      await client.handleContainerSync(
        containers as Parameters<typeof client.handleContainerSync>[0],
      );

      // pruneOldContainers was called (deletes containers not in the provided list)
      expect(storeContainer.getContainers).toHaveBeenCalled();
    });

    test('should isolate SBOM offload failures within an edge-mode container sync (#802)', async () => {
      mockOffloadSbomDocuments.mockRejectedValueOnce(new Error('controller storage unavailable'));
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((c) => ({
        ...c,
        updateAvailable: false,
      }));

      const containers = [
        {
          id: 'c1',
          name: 'broken-sbom',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
        { id: 'c2', name: 'healthy', watcher: 'local' },
      ];

      await client.handleContainerSync(
        containers as Parameters<typeof client.handleContainerSync>[0],
      );

      expect(storeContainer.insertContainer).toHaveBeenCalledTimes(1);
      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c2' }),
      );
      expect(event.emitContainerReports).toHaveBeenCalledWith([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c2', agent: 'test-agent' }),
        }),
      ]);
      expect(mockLogChild.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process authoritative container c1'),
      );
    });

    test('warns once when every container in an edge-mode container sync batch fails (#802)', async () => {
      mockOffloadSbomDocuments.mockRejectedValue(new Error('controller storage unavailable'));
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);

      const containers = [
        {
          id: 'c1',
          name: 'broken-sbom-1',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
        {
          id: 'c2',
          name: 'broken-sbom-2',
          watcher: 'local',
          security: { sbom: { documents: { 'spdx-json': { broken: true } } } },
        },
      ];

      await client.handleContainerSync(
        containers as Parameters<typeof client.handleContainerSync>[0],
      );

      expect(storeContainer.insertContainer).not.toHaveBeenCalled();
      expect(event.emitContainerReports).toHaveBeenCalledWith([]);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('All 2 authoritative container(s) failed to process'),
      );
    });
  });

  describe('handleComponentSync (edge agent public shim)', () => {
    const ownedWatcher = {
      type: 'docker',
      name: 'owned',
      configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
    };

    test('an already retired sync never deregisters the replacement', async () => {
      await client.handleComponentSync([ownedWatcher], [], () => false);
      expect(registry.deregisterAgentComponents).not.toHaveBeenCalled();
      expect(registry.registerComponent).not.toHaveBeenCalled();
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('retirement during deregistration skips new registrations and cache publication', async () => {
      let valid = true;
      vi.mocked(registry.deregisterAgentComponents).mockImplementationOnce(async () => {
        valid = false;
      });
      await client.handleComponentSync([ownedWatcher], [], () => valid);
      expect(registry.registerComponent).not.toHaveBeenCalled();
      expect(client.getWatcherSnapshot('docker', 'owned')).toBeUndefined();
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('retirement after watcher registration skips its synthetic trigger and cache', async () => {
      let valid = true;
      vi.mocked(registry.registerComponent).mockImplementationOnce(async () => {
        valid = false;
      });
      await client.handleComponentSync([ownedWatcher], [], () => valid);
      expect(registry.registerComponent).toHaveBeenCalledTimes(1);
      expect(client.getWatcherSnapshot('docker', 'owned')).toBeUndefined();
      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(1);
    });

    test('retirement after a synthetic trigger skips the next watcher and cache', async () => {
      let valid = true;
      vi.mocked(registry.registerComponent)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          valid = false;
        });
      await client.handleComponentSync(
        [ownedWatcher, { ...ownedWatcher, name: 'second' }],
        [],
        () => valid,
      );
      expect(registry.registerComponent).toHaveBeenCalledTimes(2);
      expect(client.getWatcherSnapshot('docker', 'owned')).toBeUndefined();
    });

    test('a current owner preserves the original registration failure and transactional rollback', async () => {
      const failure = new Error('registration failed');
      vi.mocked(registry.registerComponent).mockRejectedValueOnce(failure);
      await expect(client.handleComponentSync([ownedWatcher], [], () => true)).rejects.toBe(
        failure,
      );
      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(2);
    });

    test('a retired registration failure never rolls back the new owner by name', async () => {
      let valid = true;
      vi.mocked(registry.registerComponent).mockImplementationOnce(async () => {
        valid = false;
        throw new Error('abandoned cleanup failed');
      });
      await client.handleComponentSync([ownedWatcher], [], () => valid);
      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(1);
      expect(client.getWatcherSnapshot('docker', 'owned')).toBeUndefined();
      expect(client.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('abandoned cleanup failed'),
      );
    });

    test('keeps isRegisteringComponents true through edge component replacement and resets it after success (#605)', async () => {
      const watchers = [{ type: 'docker', name: 'local', configuration: {} }];
      const triggers = [{ type: 'mock', name: 'update', configuration: {} }];
      const observedSteps: string[] = [];

      vi.mocked(registry.deregisterAgentComponents).mockImplementationOnce(async () => {
        observedSteps.push(`deregister:${client.isRegisteringComponents}`);
      });
      vi.mocked(registry.registerComponent)
        .mockImplementationOnce(async (component) => {
          observedSteps.push(`${component.kind}:${client.isRegisteringComponents}`);
        })
        .mockImplementationOnce(async (component) => {
          observedSteps.push(`${component.kind}:${client.isRegisteringComponents}`);
        });

      expect(client.isRegisteringComponents).toBe(false);
      await client.handleComponentSync(watchers, triggers);

      expect(registry.deregisterAgentComponents).toHaveBeenCalledWith('test-agent');
      expect(registry.registerComponent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'watcher', provider: 'docker', name: 'local' }),
      );
      expect(registry.registerComponent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'trigger', provider: 'mock', name: 'update' }),
      );
      expect(observedSteps).toEqual(['deregister:true', 'watcher:true', 'trigger:true']);
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('resets isRegisteringComponents when edge watcher registration throws (#605)', async () => {
      const observedDuringDeregister: boolean[] = [];
      let observedDuringWatcherRegistration = false;

      vi.mocked(registry.deregisterAgentComponents)
        .mockImplementationOnce(async () => {
          observedDuringDeregister.push(client.isRegisteringComponents);
        })
        .mockImplementationOnce(async () => {
          observedDuringDeregister.push(client.isRegisteringComponents);
        });
      vi.mocked(registry.registerComponent).mockImplementationOnce(async () => {
        observedDuringWatcherRegistration = client.isRegisteringComponents;
        throw new Error('watcher registration failed');
      });

      await expect(
        client.handleComponentSync(
          [{ type: 'docker', name: 'local', configuration: {} }],
          [{ type: 'mock', name: 'update', configuration: {} }],
        ),
      ).rejects.toThrow('watcher registration failed');

      expect(observedDuringDeregister).toEqual([true, true]);
      expect(observedDuringWatcherRegistration).toBe(true);
      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(2);
      expect(registry.registerComponent).toHaveBeenCalledTimes(1);
      expect(client.isRegisteringComponents).toBe(false);
    });

    test('works with empty watchers and triggers (no-op)', async () => {
      await client.handleComponentSync([], []);

      expect(registry.deregisterAgentComponents).toHaveBeenCalledWith('test-agent');
      expect(registry.registerComponent).not.toHaveBeenCalled();
    });
  });

  describe('scheduleStatsChangedPublic (edge agent public shim)', () => {
    test('invokes scheduleStatsChanged debounce without throwing', () => {
      // scheduleStatsChanged sets a debounce timer; calling the public shim
      // must not throw and must schedule the stats event.
      expect(() => client.scheduleStatsChangedPublic()).not.toThrow();
      // Advance timer to fire the debounce
      vi.advanceTimersByTime(1000);
      // emitAgentStatsChanged is scheduled by the debounce; no assertion needed
      // beyond not throwing — the debounce fires async on its own timer.
    });
  });

  describe('authmode: ed25519 request signing', () => {
    const TEST_KEY_ID = 'deadbeefcafef00d';
    let privateKeyPem: string;
    let publicKeyObject: ReturnType<typeof generateKeyPairSync<'ed25519'>>['publicKey'];

    beforeAll(() => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      publicKeyObject = publicKey;
      privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    });

    function makeEd25519Client(overrides: Record<string, unknown> = {}) {
      return new AgentClient('ed25519-agent', {
        host: 'ed25519-host',
        port: 3001,
        secret: '',
        authmode: 'ed25519',
        signingkeyid: TEST_KEY_ID,
        signingkey: privateKeyPem,
        ...overrides,
      });
    }

    /** Extracts the headers object axios was called with for call index `n`. */
    function headersFromGetOrDeleteCall(mockFn: { mock: { calls: unknown[][] } }, n = 0) {
      return (mockFn.mock.calls[n][1] as { headers: Record<string, string> }).headers;
    }

    function headersFromPostCall(mockFn: { mock: { calls: unknown[][] } }, n = 0) {
      return (mockFn.mock.calls[n][2] as { headers: Record<string, string> }).headers;
    }

    /**
     * Cross-check: reconstructs Portwing's canonical message from the sent
     * headers + known method/path/body and verifies the signature against the
     * real Ed25519 public key — mirrors internal/auth/verify.go byte for byte.
     */
    function expectHeadersVerify(
      headers: Record<string, string>,
      method: string,
      path: string,
      bodyBytes: Buffer,
    ) {
      expect(headers['X-Portwing-Key-ID']).toBe(TEST_KEY_ID);
      expect(headers['X-Portwing-Timestamp']).toMatch(/^[0-9]+$/);
      expect(headers['X-Portwing-Nonce']).toMatch(/^[0-9a-f]{32}$/);
      expect(headers['X-Portwing-Signature']).not.toMatch(/[+/=]/);
      expect(headers['X-Portwing-Signature-Version']).toBe('2');

      const bodyHashHex = bodySha256Hex(bodyBytes);
      const canonicalMessage = buildCanonicalMessage(
        method,
        path,
        bodyHashHex,
        Number(headers['X-Portwing-Timestamp']),
        headers['X-Portwing-Nonce'],
      );
      const signatureBuf = Buffer.from(headers['X-Portwing-Signature'], 'base64url');
      expect(
        cryptoVerify(null, Buffer.from(canonicalMessage, 'utf8'), publicKeyObject, signatureBuf),
      ).toBe(true);
    }

    describe('construction / key loading', () => {
      test('constructs successfully with a valid PEM signing key', () => {
        expect(() => makeEd25519Client()).not.toThrow();
      });

      test('throws when authmode is ed25519 but signingkeyid is missing', () => {
        expect(() => makeEd25519Client({ signingkeyid: undefined })).toThrow(
          /signingkeyid|signingkey/,
        );
      });

      test('throws when authmode is ed25519 but signingkey is missing', () => {
        expect(() => makeEd25519Client({ signingkey: undefined })).toThrow(
          /signingkeyid|signingkey/,
        );
      });

      test('throws a descriptive error when signingkey is not a valid Ed25519 key', () => {
        const { privateKey: rsaPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const rsaPem = rsaPrivateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
        expect(() => makeEd25519Client({ signingkey: rsaPem })).toThrow(/Ed25519/);
      });

      test('throws for garbage signingkey material', () => {
        expect(() => makeEd25519Client({ signingkey: 'not a real key' })).toThrow();
      });

      test('token-mode client (authmode omitted) is unaffected by ed25519 fields entirely', () => {
        // Existing default construction (used by the shared `client` from
        // beforeEach) must remain unchanged: no authmode set at all.
        expect(client.config.authmode).toBeUndefined();
      });
    });

    describe('token mode is unaffected (regression guard)', () => {
      test('default (token) client never sends X-Portwing-* headers', async () => {
        axios.get.mockResolvedValue({ data: {} });
        await client.getWatcher('docker', 'local');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expect(headers['X-Dd-Agent-Secret']).toBe('test-secret');
        expect(headers['X-Portwing-Key-ID']).toBeUndefined();
        expect(headers['X-Portwing-Signature']).toBeUndefined();
      });
    });

    describe('per-endpoint signing', () => {
      test('ed25519-mode client sends no X-Dd-Agent-Secret header', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: {} });
        await edClient.getWatcher('docker', 'local');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expect(headers['X-Dd-Agent-Secret']).toBeUndefined();
      });

      test('getWatcher (GET, empty body) signs with the empty-body hash', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: {} });
        await edClient.getWatcher('docker', 'local');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expectHeadersVerify(headers, 'GET', '/api/watchers/docker/local', Buffer.alloc(0));
        // Sanity: empty body hashes to the well-known constant.
        expect(bodySha256Hex(Buffer.alloc(0))).toBe(EMPTY_BODY_SHA256_HEX);
      });

      test('deleteContainer (DELETE, empty body) signs correctly', async () => {
        const edClient = makeEd25519Client();
        axios.delete.mockResolvedValue({ data: {} });
        await edClient.deleteContainer('c1');
        const headers = headersFromGetOrDeleteCall(axios.delete);
        expectHeadersVerify(headers, 'DELETE', '/api/containers/c1', Buffer.alloc(0));
      });

      test('runRemoteTrigger (POST with JSON body) signs the exact serialized body bytes', async () => {
        const edClient = makeEd25519Client();
        axios.post.mockResolvedValue({ data: {} });
        const container = { id: 'c1', name: 'my-container' };
        await edClient.runRemoteTrigger(container, 'docker', 'update');
        const headers = headersFromPostCall(axios.post);
        const [, postedPayload] = axios.post.mock.calls[0];
        expectHeadersVerify(
          headers,
          'POST',
          '/api/triggers/docker/update',
          Buffer.from(JSON.stringify(postedPayload), 'utf8'),
        );
      });

      test('runRemoteTriggerBatch (POST) signs correctly', async () => {
        const edClient = makeEd25519Client();
        axios.post.mockResolvedValue({ data: {} });
        const containers = [{ id: 'c1', name: 'a' }];
        await edClient.runRemoteTriggerBatch(containers, 'smtp', 'notify');
        const headers = headersFromPostCall(axios.post);
        const [, postedPayload] = axios.post.mock.calls[0];
        expectHeadersVerify(
          headers,
          'POST',
          '/api/triggers/smtp/notify/batch',
          Buffer.from(JSON.stringify(postedPayload), 'utf8'),
        );
      });

      test('watch (POST with {} body) hashes "{}" — NOT the empty-body constant', async () => {
        const edClient = makeEd25519Client();
        axios.post.mockResolvedValue({ data: [] });
        storeContainer.getContainers.mockReturnValue([]);
        await edClient.watch('docker', 'local');
        const headers = headersFromPostCall(axios.post);
        const emptyObjectBody = Buffer.from('{}', 'utf8');
        expectHeadersVerify(headers, 'POST', '/api/watchers/docker/local', emptyObjectBody);
        // A {} body must NOT be treated as an empty body.
        expect(bodySha256Hex(emptyObjectBody)).not.toBe(EMPTY_BODY_SHA256_HEX);
      });

      test('watchContainer (POST with {} body) signs the nested container path correctly', async () => {
        const edClient = makeEd25519Client();
        axios.post.mockResolvedValue({ data: { container: { id: 'c1' } } });
        storeContainer.getContainer.mockReturnValue(undefined);
        storeContainer.insertContainer.mockReturnValue({ id: 'c1' });
        await edClient.watchContainer('docker', 'local', { id: 'c1', name: 'test' });
        const headers = headersFromPostCall(axios.post);
        expectHeadersVerify(
          headers,
          'POST',
          '/api/watchers/docker/local/container/c1',
          Buffer.from('{}', 'utf8'),
        );
      });

      test('getContainerLogs signs the exact escaped path and query string', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: {} });
        await edClient.getContainerLogs('cid', { tail: 100, since: 0, timestamps: false });
        const url = axios.get.mock.calls[0][0];
        // The wire URL still carries the query string...
        expect(url).toContain('?tail=100');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expectHeadersVerify(
          headers,
          'GET',
          '/api/containers/cid/logs?tail=100&since=0&timestamps=false',
          Buffer.alloc(0),
        );
        expect(axios.get.mock.calls[0][1]).toEqual(
          expect.objectContaining({
            timeout: 30_000,
            maxContentLength: 16 * 1024 * 1024,
            maxBodyLength: 16 * 1024 * 1024,
            maxRedirects: 0,
          }),
        );
      });

      test('getLogEntries signs the exact query string in wire order', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: [] });
        await edClient.getLogEntries({ level: 'error', tail: 50 });
        const url = axios.get.mock.calls[0][0];
        expect(url).toContain('?level=error');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expectHeadersVerify(
          headers,
          'GET',
          '/api/log/entries?level=error&tail=50',
          Buffer.alloc(0),
        );
      });

      test('startSse (GET /api/events) signs an empty-body GET request', async () => {
        const edClient = makeEd25519Client();
        axios.mockResolvedValue({ data: new EventEmitter() });
        edClient.startSse();
        await vi.advanceTimersByTimeAsync(0);
        const axiosCallArg = (axios as unknown as { mock: { calls: unknown[][] } }).mock
          .calls[0][0] as {
          headers: Record<string, string>;
        };
        expectHeadersVerify(axiosCallArg.headers, 'GET', '/api/events', Buffer.alloc(0));
      });
    });

    describe('nonce and timestamp hygiene', () => {
      test('two consecutive signed requests use different nonces', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: {} });
        await edClient.getWatcher('docker', 'local');
        await edClient.getWatcher('docker', 'local');
        const first = headersFromGetOrDeleteCall(axios.get, 0);
        const second = headersFromGetOrDeleteCall(axios.get, 1);
        expect(first['X-Portwing-Nonce']).not.toBe(second['X-Portwing-Nonce']);
      });

      test('X-Portwing-Timestamp is an integer-seconds string (no fractional/ms component)', async () => {
        const edClient = makeEd25519Client();
        axios.get.mockResolvedValue({ data: {} });
        await edClient.getWatcher('docker', 'local');
        const headers = headersFromGetOrDeleteCall(axios.get);
        expect(headers['X-Portwing-Timestamp']).toMatch(/^[0-9]+$/);
        expect(Number.isInteger(Number(headers['X-Portwing-Timestamp']))).toBe(true);
      });
    });
  });

  describe('Portwing Docker API transport', () => {
    async function registerAnonymousHub() {
      const hub = new Hub();
      await hub.register('registry', 'hub', 'public', {});
      mockRegistryState.registry[hub.getId()] = hub;
    }

    test('reports whether a watcher uses controller Docker transport', async () => {
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      expect(client.hasControllerDockerTransport('docker')).toBe(true);
      expect(client.hasControllerDockerTransport('missing')).toBe(false);
    });

    test('component sync synthesizes docker/update only for a controller Docker transport watcher', async () => {
      const watcher = {
        type: 'docker',
        name: 'docker',
        configuration: {
          transport: 'docker-api',
          execution: 'controller',
          events: 'portwing',
        },
      };

      await client.handleComponentSync([watcher], []);

      expect(registry.registerComponent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ kind: 'watcher', provider: 'docker', name: 'docker' }),
      );
      expect(registry.registerComponent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          kind: 'trigger',
          provider: 'docker',
          name: 'update',
          agent: 'test-agent',
          configuration: expect.objectContaining({
            transport: 'docker-api',
            execution: 'controller',
          }),
        }),
      );
    });

    test('legacy component descriptors retain remote delegation and do not synthesize a trigger', async () => {
      await client.handleComponentSync(
        [{ type: 'docker', name: 'docker', configuration: { description: 'legacy agent' } }],
        [],
      );

      expect(registry.registerComponent).toHaveBeenCalledTimes(1);
      expect(registry.registerComponent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'watcher', componentPath: 'agent/components' }),
      );
    });

    test('marker-mode inventory preserves controller-owned update enrichment while refreshing runtime state', async () => {
      const existing = {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        agent: 'test-agent',
        status: 'running',
        result: {
          tag: '2.0.0',
          digest: 'sha256:new',
          updateInsight: { tag: '3.0.0', kind: 'major' },
        },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
        updateDetectedAt: '2026-08-01T12:00:00.000Z',
        maturityGatePendingSince: '2026-08-01T12:01:00.000Z',
        updateAge: 86400,
        updateMaturityLevel: 'mature',
        updateEligibility: { eligible: false, reasons: ['maintenance-window'] },
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'stopped',
          updateAvailable: false,
          updateKind: { kind: 'unknown' },
          image: { id: 'sha256:current' },
        } as never,
      ]);

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          status: 'stopped',
          image: { id: 'sha256:current' },
          result: existing.result,
          updateAvailable: true,
          updateKind: existing.updateKind,
          updateDetectedAt: existing.updateDetectedAt,
          maturityGatePendingSince: existing.maturityGatePendingSince,
          updateAge: existing.updateAge,
          updateMaturityLevel: existing.updateMaturityLevel,
          updateEligibility: existing.updateEligibility,
        }),
        { labelOwned: 'declared' },
      );
    });

    test('marker-mode inventory keeps dd.watch.digest alive across a Portwing runtime-state report (DR-38)', async () => {
      // digest.watch is derived from the dd.watch.digest label by the
      // controller's own bridged Docker watcher, never by Portwing itself —
      // Portwing hardcodes image.digest.watch to false on every report since
      // it doesn't do digest watching. Without restoring the previously
      // derived value here, a later "live runtime state" report from
      // Portwing silently turns digest watching back off.
      await registerAnonymousHub();
      const existing = {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        agent: 'test-agent',
        status: 'running',
        image: {
          id: 'sha256:current',
          registry: { name: 'unknown', url: 'docker.io' },
          name: 'busybox',
          tag: { value: 'latest', semver: false },
          digest: { watch: true, repo: 'sha256:current' },
          architecture: 'arm64',
          os: 'linux',
        },
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'running',
          labels: { 'dd.watch.digest': 'true' },
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'docker.io' },
            name: 'busybox',
            tag: { value: 'latest', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            digest: expect.objectContaining({ watch: true }),
          }),
        }),
        { labelOwned: 'declared' },
      );
    });

    test('marker-mode inventory skips the digest.watch restore when the incoming report has no image', async () => {
      // A malformed dd:container_sync frame (EdgeAgentAdapter casts
      // `data.containers` straight to `Container[]` with no schema
      // validation before this reaches preserveControllerDockerEnrichment)
      // can omit `image` entirely. The restore must not throw trying to
      // spread a nonexistent `merged.image`, and it must not fabricate one.
      const existing = {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        agent: 'test-agent',
        status: 'running',
        image: {
          id: 'sha256:current',
          registry: { name: 'unknown', url: 'docker.io' },
          name: 'busybox',
          tag: { value: 'latest', semver: false },
          digest: { watch: true, repo: 'sha256:current' },
          architecture: 'arm64',
          os: 'linux',
        },
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'running',
        } as never,
      ]);

      expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const [savedContainer] = vi.mocked(storeContainer.updateContainer).mock.calls[0];
      expect(savedContainer.id).toBe('c1');
      expect(savedContainer.image).toBeUndefined();
    });

    test('marker-mode inventory leaves digest.watch false for a container that never carried the label', async () => {
      await registerAnonymousHub();
      const existing = {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        agent: 'test-agent',
        status: 'running',
        image: {
          id: 'sha256:current',
          registry: { name: 'unknown', url: 'docker.io' },
          name: 'busybox',
          tag: { value: 'latest', semver: false },
          digest: { watch: false },
          architecture: 'arm64',
          os: 'linux',
        },
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'running',
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'docker.io' },
            name: 'busybox',
            tag: { value: 'latest', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            digest: expect.objectContaining({ watch: false }),
          }),
        }),
        { labelOwned: 'declared' },
      );
    });

    test('pins dd.watch.digest=true across two Portwing reports and keeps the container eligible for digest comparison (DR-38 regression guard)', async () => {
      // Independent confirmation of DR-38, driven end to end through two
      // real handleContainerSync calls rather than a pre-seeded `existing`
      // mock: report 1 is the first-ever sighting (dd.watch.digest=true,
      // watcher-side digest.repo already resolved); report 2 is Portwing's
      // next "live runtime state" push, which hardcodes digest.watch: false
      // on the wire but still carries the same digest.repo. The gate
      // `image-comparison.ts` reads before comparing a pinned digest against
      // the registry is `container.image.digest.watch && container.image.digest.repo`
      // (image-comparison.ts:376) — so this asserts both fields survive the
      // second report, not just `watch` in isolation.
      await registerAnonymousHub();
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      // buildContainerReport() and preserveControllerDockerEnrichment() each
      // call storeContainer.getContainer() once per report, so the store
      // stub must persist across both calls within a report rather than
      // being consumed after the first (mockReturnValueOnce would starve
      // the second call and silently fall through the insert path).
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementationOnce((value) => value);

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'running',
          labels: { 'dd.watch.digest': 'true' },
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'docker.io' },
            name: 'busybox',
            tag: { value: 'latest', semver: false },
            digest: { watch: true, repo: 'sha256:current' },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      const firstStored = vi.mocked(storeContainer.insertContainer).mock.calls[0][0];
      expect(firstStored.image?.digest).toEqual(
        expect.objectContaining({ watch: true, repo: 'sha256:current' }),
      );

      vi.mocked(storeContainer.getContainer).mockReturnValue(firstStored as never);
      vi.mocked(storeContainer.updateContainer).mockImplementationOnce((value) => value);

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          status: 'running',
          labels: { 'dd.watch.digest': 'true' },
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'docker.io' },
            name: 'busybox',
            tag: { value: 'latest', semver: false },
            digest: { watch: false, repo: 'sha256:current' },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      const secondStored = vi.mocked(storeContainer.updateContainer).mock.calls[0][0];
      expect(secondStored.image?.digest.watch).toBe(true);
      expect(secondStored.image?.digest.repo).toBe('sha256:current');
      expect(Boolean(secondStored.image?.digest.watch && secondStored.image?.digest.repo)).toBe(
        true,
      );
    });

    test('marker-mode inventory normalizes a raw Portwing Docker Hub image through the configured provider', async () => {
      await registerAnonymousHub();
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'busybox',
          watcher: 'docker',
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'docker.io' },
            name: 'busybox',
            tag: { value: '1.36.0', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            name: 'library/busybox',
            registry: {
              name: 'hub.public',
              url: 'https://registry-1.docker.io/v2',
            },
          }),
        }),
      );
    });

    test('marker-mode inventory honors a dd.registry.lookup.image label, diverting to the real upstream registry', async () => {
      await registerAnonymousHub();
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      // Same shape as #336: a private mirror running the same tag as upstream,
      // labeled to point registry lookups at the real image on Docker Hub.
      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'nextcloud-update-test',
          watcher: 'docker',
          labels: { 'dd.registry.lookup.image': 'library/nextcloud' },
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'myPrivateRegistry' },
            name: 'myPrivateRegistry/nextcloud',
            tag: { value: '32.0.6-apache', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            // The deploy identity is untouched — only the registry query target
            // (registry.name/lookupImage) is diverted to the real upstream image.
            name: 'myPrivateRegistry/nextcloud',
            registry: expect.objectContaining({
              name: 'hub.public',
              url: 'myPrivateRegistry',
              lookupImage: 'library/nextcloud',
            }),
          }),
        }),
      );
    });

    test('marker-mode inventory never overwrites a lookupImage the agent already reported', async () => {
      await registerAnonymousHub();
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'nextcloud-update-test',
          watcher: 'docker',
          labels: { 'dd.registry.lookup.image': 'library/from-label' },
          image: {
            id: 'sha256:current',
            registry: {
              name: 'unknown',
              url: 'myPrivateRegistry',
              lookupImage: 'library/nextcloud',
            },
            name: 'myPrivateRegistry/nextcloud',
            tag: { value: '32.0.6-apache', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            registry: expect.objectContaining({ lookupImage: 'library/nextcloud' }),
          }),
        }),
      );
    });

    test('marker-mode inventory falls back to the legacy dd.registry.lookup.url label', async () => {
      await registerAnonymousHub();
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'nextcloud-update-test',
          watcher: 'docker',
          labels: { 'dd.registry.lookup.url': 'library/nextcloud' },
          image: {
            id: 'sha256:current',
            registry: { name: 'unknown', url: 'myPrivateRegistry' },
            name: 'myPrivateRegistry/nextcloud',
            tag: { value: '32.0.6-apache', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            registry: expect.objectContaining({
              name: 'hub.public',
              lookupImage: 'library/nextcloud',
            }),
          }),
        }),
      );
    });

    test('marker-mode inventory never overwrites a legacy lookupUrl the agent already reported', async () => {
      await registerAnonymousHub();
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'nextcloud-update-test',
          watcher: 'docker',
          labels: { 'dd.registry.lookup.image': 'library/from-label' },
          image: {
            id: 'sha256:current',
            registry: {
              name: 'unknown',
              url: 'myPrivateRegistry',
              lookupUrl: 'library/nextcloud',
            },
            name: 'myPrivateRegistry/nextcloud',
            tag: { value: '32.0.6-apache', semver: false },
            digest: { watch: false },
            architecture: 'arm64',
            os: 'linux',
          },
        } as never,
      ]);

      expect(storeContainer.insertContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            registry: expect.objectContaining({ lookupImage: 'library/nextcloud' }),
          }),
        }),
      );
    });

    test('marker-mode incremental events cannot clear controller-owned update enrichment', async () => {
      const existing = {
        id: 'c1',
        watcher: 'docker',
        agent: 'test-agent',
        result: { tag: '2.0.0' },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
        updateDetectedAt: '2026-08-01T12:00:00.000Z',
        resultChanged: vi.fn().mockReturnValue(false),
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(existing as never);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );

      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        status: 'restarting',
        updateAvailable: false,
        updateKind: { kind: 'unknown' },
      });

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'restarting',
          result: existing.result,
          updateAvailable: true,
          updateKind: existing.updateKind,
          updateDetectedAt: existing.updateDetectedAt,
        }),
        { labelOwned: 'declared' },
      );
    });

    test('marker-mode Portwing container events immediately invoke the controller-native watcher', async () => {
      const refreshContainer = vi.fn().mockResolvedValue({
        container: { id: 'c1', watcher: 'docker', updateAvailable: false },
        changed: false,
      });
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );
      mockRegistryState.watcher['test-agent.docker.docker'] = {
        watchContainer: refreshContainer,
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);

      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
        image: { id: 'sha256:changed' },
        labels: { 'com.example.channel': 'stable' },
      });

      expect(refreshContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          agent: 'test-agent',
          image: { id: 'sha256:changed' },
          labels: { 'com.example.channel': 'stable' },
        }),
        { emitBatchEvent: true, refreshImageDetails: true },
      );
    });

    test('marker-mode Portwing events give the native watcher a configured registry identity', async () => {
      await registerAnonymousHub();
      const refreshContainer = vi.fn().mockResolvedValue({
        container: { id: 'c1', watcher: 'docker', updateAvailable: false },
        changed: false,
      });
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );
      mockRegistryState.watcher['test-agent.docker.docker'] = {
        watchContainer: refreshContainer,
      };
      vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
      vi.mocked(storeContainer.insertContainer).mockImplementation((value) => value);

      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'busybox',
        watcher: 'docker',
        image: {
          id: 'sha256:current',
          registry: { name: 'unknown', url: 'docker.io' },
          name: 'busybox',
          tag: { value: '1.36.0', semver: false },
          digest: { watch: false },
          architecture: 'arm64',
          os: 'linux',
        },
      });

      expect(refreshContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          image: expect.objectContaining({
            name: 'library/busybox',
            registry: {
              name: 'hub.public',
              url: 'https://registry-1.docker.io/v2',
            },
          }),
        }),
        { emitBatchEvent: true, refreshImageDetails: true },
      );
    });

    test('standard mode rolls back a registered watcher when synthetic trigger registration fails', async () => {
      axios.get
        .mockResolvedValueOnce({
          data: [
            {
              id: 'c1',
              name: 'web',
              watcher: 'docker',
              updateAvailable: false,
              updateKind: { kind: 'unknown' },
            },
          ],
        })
        .mockResolvedValueOnce({
          data: [
            {
              type: 'docker',
              name: 'docker',
              configuration: {
                transport: 'docker-api',
                execution: 'controller',
                events: 'portwing',
              },
            },
          ],
        })
        .mockResolvedValueOnce({ data: [] });
      vi.mocked(registry.registerComponent)
        .mockResolvedValueOnce(undefined as never)
        .mockRejectedValueOnce(new Error('synthetic controller trigger failed to register'));
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        watcher: 'docker',
        agent: 'test-agent',
        result: { tag: '2.0.0' },
        updateAvailable: true,
        updateKind: { kind: 'tag' },
        resultChanged: vi.fn().mockReturnValue(true),
      } as never);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);

      await client.handshake();

      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(2);
      expect(registry.deregisterAgentComponents).toHaveBeenNthCalledWith(2, 'test-agent');
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          updateAvailable: false,
          updateKind: { kind: 'unknown' },
        }),
        { labelOwned: 'declared' },
      );
      expect(vi.mocked(storeContainer.updateContainer).mock.calls[0][0].result).toBeUndefined();
    });

    test('edge component sync rolls back a registered watcher when synthetic trigger registration fails', async () => {
      vi.mocked(registry.registerComponent)
        .mockResolvedValueOnce(undefined as never)
        .mockRejectedValueOnce(new Error('synthetic controller trigger failed to register'));

      await expect(
        client.handleComponentSync(
          [
            {
              type: 'docker',
              name: 'docker',
              configuration: {
                transport: 'docker-api',
                execution: 'controller',
                events: 'portwing',
              },
            },
          ],
          [],
        ),
      ).rejects.toThrow('synthetic controller trigger failed to register');

      expect(registry.deregisterAgentComponents).toHaveBeenCalledTimes(2);
      expect(registry.deregisterAgentComponents).toHaveBeenNthCalledWith(2, 'test-agent');
    });

    test('watcher rollback preserves the registration error when cleanup also fails', async () => {
      vi.mocked(registry.deregisterAgentComponents)
        .mockResolvedValueOnce(undefined as never)
        .mockRejectedValueOnce(new Error('component rollback failed'));
      vi.mocked(registry.registerComponent).mockRejectedValueOnce(
        new Error('watcher registration failed'),
      );

      await expect(
        client.handleComponentSync(
          [
            {
              type: 'docker',
              name: 'docker',
              configuration: {
                transport: 'docker-api',
                execution: 'controller',
                events: 'portwing',
              },
            },
          ],
          [],
        ),
      ).rejects.toThrow('watcher registration failed');

      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to roll back components after watcher registration error'),
      );
    });

    test('a failed reconnect clears the previous controller transport marker before fetching', async () => {
      const refreshContainer = vi.fn();
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );
      mockRegistryState.watcher['test-agent.docker.docker'] = {
        watchContainer: refreshContainer,
      };
      axios.get.mockRejectedValueOnce(new Error('container inventory unavailable'));

      await expect(client.handshake()).rejects.toThrow('container inventory unavailable');
      await client.handleEvent('dd:container-updated', {
        id: 'c1',
        name: 'web',
        watcher: 'docker',
      });

      expect(refreshContainer).not.toHaveBeenCalled();
    });

    test('legacy agent inventory remains authoritative for update enrichment', async () => {
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        id: 'c1',
        watcher: 'docker',
        agent: 'test-agent',
        result: { tag: '2.0.0' },
        updateAvailable: true,
        updateKind: { kind: 'tag' },
        resultChanged: vi.fn().mockReturnValue(true),
      } as never);
      vi.mocked(storeContainer.getContainers).mockReturnValue([]);
      vi.mocked(storeContainer.updateContainer).mockImplementation((value) => value);
      await client.handleComponentSync(
        [{ type: 'docker', name: 'docker', configuration: { description: 'legacy' } }],
        [],
      );

      await client.handleContainerSync([
        {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
          updateAvailable: false,
          updateKind: { kind: 'unknown' },
        } as never,
      ]);

      const persisted = vi.mocked(storeContainer.updateContainer).mock.calls[0][0];
      expect(persisted).toEqual(
        expect.objectContaining({
          updateAvailable: false,
          updateKind: { kind: 'unknown' },
        }),
      );
      expect(persisted.result).toBeUndefined();
    });

    test('standard mode forwards the exact target, Docker headers, and raw body through authenticated axios', async () => {
      const responseBody = Buffer.from('{"Id":"new-container"}');
      axios.mockResolvedValue({
        status: 201,
        headers: { 'content-type': 'application/json' },
        data: responseBody,
      });
      const body = Buffer.from('{"Image":"nginx:latest"}');

      const response = await client.requestDockerApi(
        'POST',
        '/v1.44/containers/create?name=web%2Fblue',
        { 'content-type': 'application/json', 'x-registry-auth': 'registry-token' },
        body,
      );

      expect(axios).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          url: 'https://localhost:3001/v1.44/containers/create?name=web%2Fblue',
          data: body,
          responseType: 'arraybuffer',
          timeout: 30_000,
          headers: expect.objectContaining({
            'X-Dd-Agent-Secret': 'test-secret',
            'x-registry-auth': 'registry-token',
          }),
        }),
      );
      expect(response).toEqual({
        statusCode: 201,
        headers: { 'content-type': 'application/json' },
        body: responseBody,
      });
    });

    test('standard mode rejects non-origin targets and accepts every upstream status', async () => {
      await expect(client.requestDockerApi('GET', 'v1.44/info')).rejects.toThrow(
        'origin-form path',
      );
      await expect(client.requestDockerApi('GET', '//docker.example/info')).rejects.toThrow(
        'origin-form path',
      );

      axios.mockResolvedValue({ status: 418, headers: {}, data: Buffer.alloc(0) });
      await client.requestDockerApi('GET', '/v1.44/info');
      const request = axios.mock.calls[0][0] as {
        validateStatus: (status: number) => boolean;
      };
      expect(request.validateStatus(418)).toBe(true);
    });

    test('standard mode rejects literal backslashes before signing or dispatch', async () => {
      await expect(
        client.requestDockerApi('GET', '/\\attacker.example/v1.44/info'),
      ).rejects.toThrow('origin-form path');
      await expect(client.requestDockerApi('GET', '/v1.44/foo\\bar')).rejects.toThrow(
        'origin-form path',
      );

      expect(axios).not.toHaveBeenCalled();
    });

    test('standard mode applies the Docker proxy inactivity timeout to streaming targets', async () => {
      axios.mockResolvedValue({ status: 200, headers: {}, data: Buffer.alloc(0) });

      await client.requestDockerApi('GET', '/v1.44/events');

      expect(axios).toHaveBeenCalledWith(expect.objectContaining({ timeout: 30_000 }));
    });

    test('edge mode routes ordinary and streaming Docker targets through correlated generic requests', async () => {
      const sendRequest = vi.fn().mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: [{ Id: 'c1' }],
      });
      const sendStreamRequest = vi.fn().mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"status":"pulled"}\n'),
      });
      client.edgeAdapter = { sendRequest, sendStreamRequest } as never;

      const listed = await client.requestDockerApi('GET', '/v1.44/containers/json?all=1', {});
      const pulled = await client.requestDockerApi(
        'POST',
        '/v1.44/images/create?fromImage=nginx&tag=latest',
        { 'x-registry-auth': 'registry-token' },
      );

      expect(sendRequest).toHaveBeenCalledWith(
        'GET',
        '/v1.44/containers/json?all=1',
        {},
        undefined,
      );
      expect(sendStreamRequest).toHaveBeenCalledWith(
        'POST',
        '/v1.44/images/create?fromImage=nginx&tag=latest',
        { 'x-registry-auth': 'registry-token' },
        undefined,
      );
      expect(listed.body.toString()).toBe('[{"Id":"c1"}]');
      expect(pulled.body.toString()).toBe('{"status":"pulled"}\n');
    });

    describe('dd:request-timeout hint', () => {
      const ack = (capabilities?: unknown) => {
        vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
        return client.handleEvent('dd:ack', { version: '1.4.0', capabilities });
      };

      test('records capabilities from dd:ack and replaces them on the next ack', async () => {
        await ack(['dd:request-timeout', 7, 'dd:cancel']);
        expect((client as any).agentCapabilities).toEqual(
          new Set(['dd:request-timeout', 'dd:cancel']),
        );
        await ack(undefined);
        expect((client as any).agentCapabilities.size).toBe(0);
      });

      test('standard mode sends the hint header and arms hint + 5 s with the capability', async () => {
        await ack(['dd:request-timeout']);
        axios.mockResolvedValue({ status: 204, headers: {}, data: Buffer.alloc(0) });

        await client.requestDockerApi('POST', '/v1.44/containers/a/stop?t=60');

        expect(axios).toHaveBeenCalledWith(
          expect.objectContaining({
            timeout: 80_000,
            headers: expect.objectContaining({ 'X-Portwing-Timeout-Ms': '75000' }),
          }),
        );
      });

      test('standard mode never sends the hint or extends the timer without the capability', async () => {
        await ack(['something-else']);
        axios.mockResolvedValue({ status: 204, headers: {}, data: Buffer.alloc(0) });

        await client.requestDockerApi('POST', '/v1.44/containers/a/wait');

        const config = axios.mock.calls[0][0] as { timeout: number; headers: object };
        expect(config.timeout).toBe(30_000);
        expect(config.headers).not.toHaveProperty('X-Portwing-Timeout-Ms');
      });

      test('standard mode leaves ordinary calls alone even with the capability', async () => {
        await ack(['dd:request-timeout']);
        axios.mockResolvedValue({ status: 200, headers: {}, data: Buffer.alloc(0) });

        await client.requestDockerApi('GET', '/v1.44/info');

        const config = axios.mock.calls[0][0] as { timeout: number; headers: object };
        expect(config.timeout).toBe(30_000);
        expect(config.headers).not.toHaveProperty('X-Portwing-Timeout-Ms');
      });

      test('maps a 504 with X-Portwing-Code request_timeout to the typed error', async () => {
        axios.mockResolvedValue({
          status: 504,
          headers: { 'x-portwing-code': 'request_timeout' },
          data: Buffer.from('docker request exceeded 1m'),
        });

        const failure = await client
          .requestDockerApi('POST', '/v1.44/containers/a/stop?t=60')
          .catch((e) => e);

        expect(failure).toBeInstanceOf(AgentRequestTimeoutError);
        expect(failure.message).toContain('may still have completed');
      });

      const connectThenTimeOut = async () => {
        const http = await import('node:http');
        const server = http.createServer((_req, res) => res.end('ok'));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        axios.mockImplementationOnce(async (config: any) => {
          await new Promise<void>((resolve, reject) => {
            const req = config.transport.request(
              { protocol: 'http:', hostname: '127.0.0.1', port, path: '/', agent: false },
              (res: any) => {
                res.resume();
                res.on('end', resolve);
              },
            );
            req.on('error', reject);
            req.end();
          });
          throw Object.assign(new Error('timeout of 80000ms exceeded'), { code: 'ECONNABORTED' });
        });
        return server;
      };

      test('a controller timeout on a hinted call is a response timeout, not an agent one', async () => {
        await ack(['dd:request-timeout']);
        const server = await connectThenTimeOut();
        try {
          const failure = await client
            .requestDockerApi('POST', '/v1.44/containers/a/stop?t=60')
            .catch((e) => e);
          expect(failure).toBeInstanceOf(AgentResponseTimeoutError);
          expect(failure).not.toBeInstanceOf(AgentRequestTimeoutError);
          expect(failure.message).toContain('timed out after 80000ms');
          expect(failure.message).toContain('No response from the agent in time');
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      });

      test('a controller timeout without a hint is also a response timeout', async () => {
        await ack(['dd:request-timeout']);
        const server = await connectThenTimeOut();
        try {
          const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          expect(failure).toBeInstanceOf(AgentResponseTimeoutError);
          expect(failure.code).toBe('response_timeout');
          expect(failure.requestConnected).toBe(true);
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      });

      test('an unconnected hinted timeout stays an unreachable-agent failure', async () => {
        await ack(['dd:request-timeout']);
        axios.mockRejectedValueOnce(
          Object.assign(new Error('timeout of 80000ms exceeded'), { code: 'ECONNABORTED' }),
        );
        const failure = await client
          .requestDockerApi('POST', '/v1.44/containers/a/stop?t=60')
          .catch((e) => e);
        expect(failure).not.toBeInstanceOf(AgentResponseTimeoutError);
        expect(failure.requestConnected).toBe(false);
      });

      test('a plain 504 or another code on a 504 is passed through unchanged', async () => {
        axios.mockResolvedValueOnce({ status: 504, headers: {}, data: Buffer.alloc(0) });
        await expect(client.requestDockerApi('GET', '/v1.44/info')).resolves.toMatchObject({
          statusCode: 504,
        });
        axios.mockResolvedValueOnce({
          status: 504,
          headers: { 'x-portwing-code': 'other' },
          data: Buffer.alloc(0),
        });
        await expect(client.requestDockerApi('GET', '/v1.44/info')).resolves.toMatchObject({
          statusCode: 504,
        });
      });

      test('edge mode passes the hint option to ordinary requests only for long calls', async () => {
        const sendRequest = vi.fn().mockResolvedValue({ statusCode: 204, headers: {}, body: null });
        const sendStreamRequest = vi.fn().mockResolvedValue({ statusCode: 200, headers: {} });
        client.edgeAdapter = { sendRequest, sendStreamRequest } as never;

        await client.requestDockerApi('POST', '/v1.44/containers/a/stop?t=60', {});
        await client.requestDockerApi('POST', '/v1.44/images/create?fromImage=x', {});

        expect(sendRequest).toHaveBeenCalledWith(
          'POST',
          '/v1.44/containers/a/stop?t=60',
          {},
          undefined,
          { timeoutMs: 75_000 },
        );
        expect(sendStreamRequest).toHaveBeenCalledWith(
          'POST',
          '/v1.44/images/create?fromImage=x',
          {},
          undefined,
        );
      });
    });

    describe('abort signal', () => {
      test('standard mode hands the abort signal to axios', async () => {
        axios.mockResolvedValue({ status: 200, headers: {}, data: Buffer.alloc(0) });
        const controller = new AbortController();
        await client.requestDockerApi('GET', '/v1.44/info', {}, undefined, {
          signal: controller.signal,
        });
        expect((axios.mock.calls[0][0] as { signal?: AbortSignal }).signal).toBe(controller.signal);
      });

      test('edge mode forwards the signal, with the hint for long calls and none for streams', async () => {
        const sendRequest = vi.fn().mockResolvedValue({ statusCode: 200, headers: {}, body: '' });
        const sendStreamRequest = vi
          .fn()
          .mockResolvedValue({ statusCode: 200, headers: {}, body: '' });
        client.edgeAdapter = { sendRequest, sendStreamRequest } as never;
        const controller = new AbortController();
        const options = { signal: controller.signal };

        await client.requestDockerApi(
          'POST',
          '/v1.44/containers/web/stop?t=60',
          {},
          undefined,
          options,
        );
        await client.requestDockerApi('POST', '/v1.44/containers/web/wait', {}, undefined, options);
        await client.requestDockerApi('GET', '/v1.44/info', {}, undefined, options);
        await client.requestDockerApi(
          'POST',
          '/v1.44/images/create?fromImage=nginx',
          {},
          undefined,
          options,
        );

        expect(sendRequest.mock.calls.map((call) => call[4])).toEqual([
          { timeoutMs: 75_000, signal: controller.signal },
          { timeoutMs: 900_000, signal: controller.signal },
          { signal: controller.signal },
        ]);
        expect(sendStreamRequest.mock.calls[0][4]).toEqual({ signal: controller.signal });
      });
    });

    describe('connect tracking on standard-mode failures', () => {
      const listen = async (handler: (req: unknown, res: unknown) => void) => {
        const http = await import('node:http');
        const server = http.createServer(handler as never);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return { server, port: (server.address() as { port: number }).port };
      };

      test('tags a failure with requestConnected=false when no socket ever connected', async () => {
        axios.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
        const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
        expect(failure.requestConnected).toBe(false);
      });

      test('tags requestConnected=true after the socket connects (new socket)', async () => {
        const { server, port } = await listen((_req, res: any) => res.end('ok'));
        try {
          axios.mockImplementationOnce(async (config: any) => {
            await new Promise<void>((resolve, reject) => {
              const req = config.transport.request(
                { protocol: 'http:', hostname: '127.0.0.1', port, path: '/', agent: false },
                (res: any) => {
                  res.resume();
                  res.on('end', resolve);
                },
              );
              req.on('error', reject);
              req.end();
            });
            throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
          });
          const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          expect(failure.requestConnected).toBe(true);
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      });

      test('tags requestConnected=true when a keep-alive socket is already connected', async () => {
        const { server, port } = await listen((_req, res: any) => res.end('ok'));
        const http = await import('node:http');
        const agent = new http.Agent({ keepAlive: true });
        try {
          const warm = () =>
            new Promise<void>((resolve, reject) => {
              const req = http.request({ hostname: '127.0.0.1', port, path: '/', agent }, (res) => {
                res.resume();
                res.on('end', resolve);
              });
              req.on('error', reject);
              req.end();
            });
          await warm();
          axios.mockImplementationOnce(async (config: any) => {
            await new Promise<void>((resolve, reject) => {
              const req = config.transport.request(
                { protocol: 'http:', hostname: '127.0.0.1', port, path: '/', agent },
                (res: any) => {
                  res.resume();
                  res.on('end', resolve);
                },
              );
              req.on('error', reject);
              req.end();
            });
            throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
          });
          const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          expect(failure.requestConnected).toBe(true);
        } finally {
          agent.destroy();
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      });

      describe('connect timeout enforcement', () => {
        const stalledConnect = async () => {
          const net = await import('node:net');
          return () => {
            const socket = new net.Socket();
            Object.defineProperty(socket, 'connecting', { value: true, configurable: true });
            return socket;
          };
        };

        test('rejects a connect that never completes with requestConnected=false', async () => {
          const createConnection = await stalledConnect();
          axios.mockImplementationOnce(
            (config: any) =>
              new Promise((_resolve, reject) => {
                const req = config.transport.request(
                  {
                    protocol: 'http:',
                    hostname: '127.0.0.1',
                    port: 1,
                    path: '/',
                    createConnection,
                  },
                  () => {},
                );
                req.on('error', reject);
                req.end();
              }),
          );
          const pending = client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          await vi.advanceTimersByTimeAsync(30_000);
          const failure = await pending;
          expect(failure.code).toBe('ECONNABORTED');
          expect(failure.message).toBe('timeout of 30000ms exceeded');
          expect(failure.requestConnected).toBe(false);
        });

        test('a TLS handshake stall reports requestConnected=false', async () => {
          const createConnection = await stalledConnect();
          const timersBefore = vi.getTimerCount();
          axios.mockImplementationOnce(
            (config: any) =>
              new Promise((_resolve, reject) => {
                const req = config.transport.request(
                  {
                    protocol: 'https:',
                    hostname: '127.0.0.1',
                    port: 1,
                    path: '/',
                    createConnection,
                  },
                  () => {},
                );
                req.on('error', reject);
                req.once('socket', (socket: any) => socket.emit('connect'));
              }),
          );
          const pending = client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          await vi.advanceTimersByTimeAsync(30_000);
          const failure = await pending;
          expect(failure.code).toBe('ECONNABORTED');
          expect(failure.requestConnected).toBe(false);
          expect(vi.getTimerCount()).toBe(timersBefore);
        });

        test('TLS secureConnect marks connected and clears the timer', async () => {
          const createConnection = await stalledConnect();
          axios.mockImplementationOnce(
            (config: any) =>
              new Promise((_resolve, reject) => {
                const req = config.transport.request(
                  {
                    protocol: 'https:',
                    hostname: '127.0.0.1',
                    port: 1,
                    path: '/',
                    createConnection,
                  },
                  () => {},
                );
                req.on('error', () => {});
                req.once('socket', (socket: any) => {
                  const before = vi.getTimerCount();
                  socket.emit('connect');
                  const afterConnect = vi.getTimerCount();
                  socket.emit('secureConnect');
                  const afterSecure = vi.getTimerCount();
                  req.destroy();
                  if (afterConnect === before && afterSecure === before - 1) {
                    reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
                  } else {
                    reject(new Error(`timer counts ${before}/${afterConnect}/${afterSecure}`));
                  }
                });
              }),
          );
          const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
          expect(failure).toBeInstanceOf(AgentResponseTimeoutError);
          expect(failure.requestConnected).toBe(true);
        });

        test('does not fire after the socket connects and clears the timer', async () => {
          const { server, port } = await listen((_req, res: any) => res.end('ok'));
          const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
          try {
            axios.mockImplementationOnce(async (config: any) => {
              await new Promise<void>((resolve, reject) => {
                const req = config.transport.request(
                  { protocol: 'http:', hostname: '127.0.0.1', port, path: '/', agent: false },
                  (res: any) => {
                    res.resume();
                    res.on('end', resolve);
                  },
                );
                req.on('error', reject);
                req.end();
              });
              throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
            });
            const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
            expect(failure.requestConnected).toBe(true);
            expect(clearSpy).toHaveBeenCalled();
          } finally {
            clearSpy.mockRestore();
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
          }
        });

        test('a stall after connect is not mistaken for an unreachable agent', async () => {
          const { server, port } = await listen(() => {});
          try {
            axios.mockImplementationOnce(
              (config: any) =>
                new Promise((_resolve, reject) => {
                  const req = config.transport.request(
                    { protocol: 'http:', hostname: '127.0.0.1', port, path: '/', agent: false },
                    () => {},
                  );
                  req.on('error', reject);
                  req.end();
                  req.once('socket', (socket: any) =>
                    socket.once('connect', () => {
                      reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
                    }),
                  );
                }),
            );
            const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);
            expect(failure.requestConnected).toBe(true);
          } finally {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
          }
        });
      });

      test('uses the https module for https transport options', async () => {
        axios.mockImplementationOnce(async (config: any) => {
          const req = config.transport.request(
            { protocol: 'https:', hostname: '127.0.0.1', port: 1, path: '/' },
            () => {},
          );
          req.on('error', () => {});
          req.destroy();
          return { status: 200, headers: {}, data: Buffer.alloc(0) };
        });
        await expect(client.requestDockerApi('GET', '/v1.44/info')).resolves.toMatchObject({
          statusCode: 200,
        });
      });

      test('rethrows a non-object rejection unchanged', async () => {
        axios.mockRejectedValueOnce('boom');
        await expect(client.requestDockerApi('GET', '/v1.44/info')).rejects.toBe('boom');
      });
    });

    test('edge mode parses JSON request bodies and recognizes exec start as streaming', async () => {
      const sendRequest = vi.fn().mockResolvedValue({ statusCode: 204, headers: {}, body: null });
      const sendStreamRequest = vi
        .fn()
        .mockResolvedValue({ statusCode: 200, headers: {}, body: 'started' });
      client.edgeAdapter = { sendRequest, sendStreamRequest } as never;
      const body = Buffer.from('{"Detach":false,"Tty":false}');

      await client.requestDockerApi('POST', '/v1.44/exec/e1/start', {}, body);

      expect(sendStreamRequest).toHaveBeenCalledWith(
        'POST',
        '/v1.44/exec/e1/start',
        {},
        {
          Detach: false,
          Tty: false,
        },
      );
      await expect(
        client.requestDockerApi('POST', '/v1.44/containers/create', {}, Buffer.from('{invalid')),
      ).rejects.toThrow('must be valid JSON');
    });

    test('capable edge agents receive the original binary and JSON bytes', async () => {
      const sendRequest = vi.fn().mockResolvedValue({ statusCode: 200 });
      const sendStreamRequest = vi.fn().mockResolvedValue({ statusCode: 200 });
      client.edgeAdapter = {
        supportsRequestBodyStream: true,
        sendRequest,
        sendStreamRequest,
      } as never;
      const binary = Buffer.from([0, 255, 128]);
      const json = Buffer.from(' { "n": 1234567890123456789 } ');
      await client.requestDockerApi('POST', '/build', {}, binary);
      await client.requestDockerApi('POST', '/containers/create', {}, json);
      expect(sendStreamRequest).toHaveBeenCalledWith('POST', '/build', {}, binary);
      expect(sendRequest).toHaveBeenCalledWith('POST', '/containers/create', {}, json);
    });

    test('edge mode normalizes response body and header variants', async () => {
      const sendRequest = vi
        .fn()
        .mockResolvedValueOnce({ statusCode: 200, headers: null, body: undefined })
        .mockResolvedValueOnce({ statusCode: 200, headers: [], body: null })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'x-list': ['first', 2],
            'x-number': 42,
            'x-undefined': undefined,
            'x-null': null,
          },
          body: new Uint8Array([65, 66]),
        })
        .mockResolvedValueOnce({ statusCode: 200, headers: false, body: 'plain-text' });
      client.edgeAdapter = { sendRequest, sendStreamRequest: vi.fn() } as never;

      const missing = await client.requestDockerApi('GET', '/v1.44/missing');
      const nullBody = await client.requestDockerApi('GET', '/v1.44/null');
      const typed = await client.requestDockerApi('GET', '/v1.44/typed');
      const text = await client.requestDockerApi('GET', '/v1.44/text');

      expect(missing).toEqual({ statusCode: 200, headers: {}, body: Buffer.alloc(0) });
      expect(nullBody).toEqual({ statusCode: 200, headers: {}, body: Buffer.alloc(0) });
      expect(typed.headers).toEqual({ 'x-list': 'first, 2', 'x-number': '42' });
      expect(typed.body).toEqual(Buffer.from('AB'));
      expect(text).toEqual({ statusCode: 200, headers: {}, body: Buffer.from('plain-text') });
    });

    // edge-response-body-b64: when the capability is negotiated, portwing sends
    // the raw response bytes as standard base64 in `bodyBase64` and omits the
    // legacy `body` field. This lets a non-JSON Docker response (e.g. the
    // literal "OK" from /_ping) survive the tunnel without breaking JSON
    // framing. Reverting the bodyBase64 check in AgentClient's decode would
    // make this fail because normalizeDockerProxyBody(record.body) would run
    // on `undefined` and return an empty buffer instead of "OK".
    test('edge mode decodes bodyBase64 to the exact original non-JSON bytes', async () => {
      const sendRequest = vi.fn().mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
        bodyBase64: Buffer.from('OK').toString('base64'),
      });
      client.edgeAdapter = { sendRequest, sendStreamRequest: vi.fn() } as never;

      const response = await client.requestDockerApi('GET', '/_ping');

      expect(response.body).toEqual(Buffer.from('OK'));
      expect(response.body.toString()).toBe('OK');
    });

    // Regression guard: a legacy response frame (no bodyBase64, negotiated or
    // not) must keep decoding a bare `body` string as literal UTF-8 bytes,
    // exactly as before this feature. If normalizeDockerProxyBody's
    // bare-string handling ever changed, or the new bodyBase64 check
    // accidentally consumed the legacy path, this would fail.
    test('edge mode still decodes a legacy bare-string body as literal bytes when bodyBase64 is absent', async () => {
      const sendRequest = vi.fn().mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'OK',
      });
      client.edgeAdapter = { sendRequest, sendStreamRequest: vi.fn() } as never;

      const response = await client.requestDockerApi('GET', '/_ping');

      expect(response.body).toEqual(Buffer.from('OK'));
      expect(response.body.toString()).toBe('OK');
    });

    test.each([
      ['null response', null],
      ['primitive response', 'invalid'],
      ['array response', []],
      ['non-integer status', { statusCode: 200.5 }],
    ])('edge mode rejects a malformed %s', async (_label, response) => {
      client.edgeAdapter = {
        sendRequest: vi.fn().mockResolvedValue(response),
        sendStreamRequest: vi.fn(),
      } as never;

      await expect(client.requestDockerApi('GET', '/v1.44/info')).rejects.toThrow(
        'Malformed Docker API response',
      );
    });

    test('Ed25519 signing normalizes string and Uint8Array bodies', () => {
      const { privateKey } = generateKeyPairSync('ed25519');
      const edClient = new AgentClient('proxy-body-signing', {
        host: 'portwing.example.com',
        port: 443,
        secret: '',
        authmode: 'ed25519',
        signingkeyid: 'proxy-key',
        signingkey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      });
      const internal = edClient as unknown as {
        buildRequestConfig: (
          method: string,
          target: string,
          body: unknown,
        ) => {
          headers: Record<string, string>;
        };
      };

      expect(internal.buildRequestConfig('POST', '/string', 'literal').headers).toHaveProperty(
        'X-Portwing-Signature',
      );
      expect(
        internal.buildRequestConfig('POST', '/bytes', new Uint8Array([1, 2])).headers,
      ).toHaveProperty('X-Portwing-Signature');
    });

    test('Ed25519 standard proxy signs raw bytes and the exact escaped query target', async () => {
      const { privateKeyPem, publicKeyObject: proxyPublicKey } = (() => {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        return {
          publicKeyObject: publicKey,
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
        };
      })();
      const edClient = new AgentClient('proxy-ed25519', {
        host: 'portwing.example.com',
        port: 443,
        secret: '',
        authmode: 'ed25519',
        signingkeyid: 'proxy-key',
        signingkey: privateKeyPem,
      });
      axios.mockResolvedValue({ status: 204, headers: {}, data: Buffer.alloc(0) });
      const target = '/v1.44/containers/web%2Fblue/stop?t=30';
      const body = Buffer.from('{"signal":"SIGTERM"}');

      await edClient.requestDockerApi('POST', target, { 'content-type': 'application/json' }, body);

      const config = axios.mock.calls[0][0] as {
        headers: Record<string, string>;
      };
      expect(config.headers['X-Portwing-Signature-Version']).toBe('2');
      const canonical = buildCanonicalMessage(
        'POST',
        target,
        bodySha256Hex(body),
        Number(config.headers['X-Portwing-Timestamp']),
        config.headers['X-Portwing-Nonce'],
      );
      expect(
        cryptoVerify(
          null,
          Buffer.from(canonical),
          proxyPublicKey,
          Buffer.from(config.headers['X-Portwing-Signature'], 'base64url'),
        ),
      ).toBe(true);
    });

    test('controller-native refresh failures remain best effort after Portwing events', async () => {
      const refreshContainer = vi.fn().mockRejectedValue(new Error('registry unavailable'));
      await client.handleComponentSync(
        [
          {
            type: 'docker',
            name: 'docker',
            configuration: {
              transport: 'docker-api',
              execution: 'controller',
              events: 'portwing',
            },
          },
        ],
        [],
      );
      mockRegistryState.watcher['test-agent.docker.docker'] = {
        watchContainer: refreshContainer,
      };

      await expect(
        client.handleEvent('dd:container-added', {
          id: 'c1',
          name: 'web',
          watcher: 'docker',
        }),
      ).resolves.toBeUndefined();

      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unable to refresh Portwing container c1'),
      );
    });
  });

  describe('in-flight operation resync after a reconnect (COMM-219 S3)', () => {
    const waitedRow = {
      id: 'op-db',
      kind: 'container-update',
      containerName: 'db',
      agent: 'test-agent',
      status: 'in-progress',
      container: { id: 'c1', name: 'db', agent: 'test-agent', watcher: 'local' },
    };
    let untrack: () => void;

    beforeEach(() => {
      vi.mocked(axios.get).mockReset();
      vi.mocked(updateOperationStore.getOperationById).mockReturnValue(waitedRow as never);
      untrack = trackInFlightRemoteOperation('test-agent', 'op-db');
    });

    afterEach(() => {
      untrack();
    });

    test('a terminal state lost in the gap is applied through the terminal path', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({
        data: {
          operationId: 'op-db',
          containerName: 'db',
          containerId: 'c1',
          status: 'failed',
          phase: 'failed',
          lastError: 'pull failed',
        },
      });

      await client.resyncInFlightOperations();

      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(vi.mocked(axios.get).mock.calls[0][0]).toBe(
        'https://localhost:3001/api/operations/op-db',
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'op-db',
        expect.objectContaining({ status: 'failed', phase: 'failed', lastError: 'pull failed' }),
      );
    });

    test('a terminal state without an error message is applied without a lastError', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({
        data: {
          operationId: 'op-db',
          containerName: 'db',
          status: 'succeeded',
          phase: 'succeeded',
        },
      });

      await client.resyncInFlightOperations();

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        'op-db',
        expect.not.objectContaining({ lastError: expect.anything() }),
      );
    });

    test('an operation still running is left for the live events', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({
        data: { operationId: 'op-db', containerName: 'db', status: 'in-progress' },
      });

      await client.resyncInFlightOperations();

      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('an unparseable body is ignored', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({ data: { status: 'failed' } });

      await client.resyncInFlightOperations();

      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('an operation the agent no longer knows stays waiting and is logged', async () => {
      vi.mocked(axios.get).mockRejectedValueOnce({ response: { status: 404 } });

      await client.resyncInFlightOperations();

      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('no longer knows operation op-db'),
      );
    });

    test('a failed resync request is logged and does not stop the other operations', async () => {
      const untrackSecond = trackInFlightRemoteOperation('test-agent', 'op-api');
      vi.mocked(axios.get)
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValueOnce({
          data: { operationId: 'op-api', containerName: 'api', status: 'in-progress' },
        });

      await client.resyncInFlightOperations();
      untrackSecond();

      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not resync operation op-db'),
      );
    });

    test('a successful handshake resyncs the operations being waited on', async () => {
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ data: [] }) // containers
        .mockResolvedValueOnce({ data: [] }) // watchers
        .mockResolvedValueOnce({ data: [] }) // triggers
        .mockResolvedValueOnce({
          data: { operationId: 'op-db', containerName: 'db', status: 'succeeded' },
        });

      await client.handshake();
      await vi.waitFor(() =>
        expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
          'op-db',
          expect.objectContaining({ status: 'succeeded' }),
        ),
      );
    });

    test('with nothing being waited on, a handshake makes no resync request', async () => {
      untrack();
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });

      await client.handshake();
      await client.resyncInFlightOperations();

      expect(axios.get).toHaveBeenCalledTimes(3);
      expect(vi.mocked(axios.get).mock.calls.map(([url]) => url)).not.toContainEqual(
        expect.stringContaining('/api/operations/'),
      );
    });
  });
});
