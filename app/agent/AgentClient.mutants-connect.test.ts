/**
 * Mutation-driven coverage for the connect half of AgentClient: the Docker API
 * proxy, inventory requests, the signature v3 pin, request signing, pruning,
 * pending reports, ingest enrichment and ownership. Everything goes through the
 * public surface.
 */
import { createHash, verify as cryptoVerify, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import axios from 'axios';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('axios');
vi.mock('../security/sbom-migration.js', () => ({ offloadSbomDocuments: vi.fn() }));
vi.mock('../security/sbom-storage.js', () => ({ createSbomStorage: vi.fn(() => ({})) }));
vi.mock('../store/index.js', () => ({ getConfiguration: vi.fn(() => ({ path: '/store' })) }));
const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
const mockLogChild = vi.hoisted(() => vi.fn(() => mockLog));
vi.mock('../log/index.js', () => ({ default: { child: mockLogChild } }));
vi.mock('../store/container.js', () => ({
  getContainers: vi.fn(),
  getContainersRaw: vi.fn(),
  getContainer: vi.fn(),
  getContainerRaw: vi.fn(),
  insertContainer: vi.fn(),
  updateContainer: vi.fn(),
  deleteContainer: vi.fn(),
}));
vi.mock('../store/update-operation.js', () => ({
  getOperationById: vi.fn(),
  insertOperation: vi.fn(),
  listAgentOperations: vi.fn(() => []),
  markOperationTerminal: vi.fn(),
  updateOperation: vi.fn(),
}));
vi.mock('../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('./agent-version-alerts.js', () => ({ checkAgentVersion: vi.fn() }));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn(),
  emitContainerReports: vi.fn(),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../maturity/gate-watch.js', () => ({ maybeEmitMaturityGateCleared: vi.fn() }));
const registryState = vi.hoisted(() => ({
  trigger: {},
  watcher: {} as Record<string, unknown>,
  registry: {},
  authentication: {},
  agent: {},
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn(),
  registerComponent: vi.fn(),
  getState: vi.fn(() => registryState),
}));
const pinStore = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() }));
vi.mock('./portwing-audience.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portwing-audience.js')>()),
  getAudiencePinStore: () => pinStore,
}));

import * as event from '../event/index.js';
import * as registry from '../registry/index.js';
import { offloadSbomDocuments } from '../security/sbom-migration.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import { createContainerFixture } from '../test/helpers.js';
import { AgentClient } from './AgentClient.js';
import { AgentResponseTooLargeError } from './AgentResponseTooLargeError.js';
import { usesControllerDockerTransport } from './controller-docker-transport.js';
import { bodySha256Hex, buildCanonicalMessage } from './ed25519-signer.js';
import { trackInFlightRemoteOperation } from './inflight-operations.js';
import { AudienceMismatchError } from './portwing-audience.js';
import { CAPABILITY_UPDATE_DIGEST } from './portwing-update-digest.js';

const AGENT_ID = 'agent-a-0123456789abcdef0123456789abcdef';
const OTHER_ID = 'agent-b-fedcba9876543210fedcba9876543210';
const KEY_ID = 'deadbeefcafef00d';
const BASE_URL = 'http://agent-host:3001';
const TRANSPORT = { transport: 'docker-api', execution: 'controller', events: 'portwing' };

let privatePem: string;
let publicKey: ReturnType<typeof generateKeyPairSync<'ed25519'>>['publicKey'];
const clients: AgentClient[] = [];
const directories: string[] = [];

beforeAll(() => {
  const pair = generateKeyPairSync('ed25519');
  publicKey = pair.publicKey;
  privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
});

beforeEach(() => {
  vi.resetAllMocks();
  mockLogChild.mockImplementation(() => mockLog);
  vi.mocked(registry.getState).mockReturnValue(registryState as never);
  vi.mocked(storeContainer.getContainers).mockReturnValue([]);
  vi.mocked(storeContainer.getContainersRaw).mockReturnValue([]);
  vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);
  vi.mocked(storeContainer.updateContainer).mockImplementation((c) => c);
  vi.mocked(offloadSbomDocuments).mockImplementation(async ({ sbom }) => sbom);
  vi.mocked(event.emitAgentConnected).mockResolvedValue(undefined);
  vi.mocked(event.emitAgentDisconnected).mockResolvedValue(undefined);
  vi.mocked(event.emitAgentStatsChanged).mockResolvedValue(undefined);
  vi.mocked(event.emitBatchUpdateCompleted).mockResolvedValue(undefined);
  vi.mocked(event.emitContainerUpdateApplied).mockResolvedValue(undefined);
  for (const id of Object.keys(registryState.watcher)) delete registryState.watcher[id];
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-agent-mutants-'));
  directories.push(directory);
  return directory;
}

function makeClient(config: Record<string, unknown> = {}, name = 'a1') {
  const client = new AgentClient(name, {
    host: 'agent-host',
    port: 3001,
    secret: '',
    ...config,
  } as never);
  clients.push(client);
  return client;
}

function signedClient(config: Record<string, unknown> = {}) {
  return makeClient({
    authmode: 'ed25519',
    signingkeyid: KEY_ID,
    signingkey: privatePem,
    ...config,
  });
}

type Headers = Record<string, string>;
type Call = unknown[];

function headersOfGet(index = -1): Headers {
  const call = vi.mocked(axios.get).mock.calls.at(index) as Call;
  return (call[1] as { headers: Headers }).headers;
}

function expectSigned(headers: Headers, method: string, target: string, body = Buffer.alloc(0)) {
  const canonical = buildCanonicalMessage(
    method,
    target,
    bodySha256Hex(body),
    Number(headers['X-Portwing-Timestamp']),
    headers['X-Portwing-Nonce'],
  );
  expect(
    cryptoVerify(
      null,
      Buffer.from(canonical),
      publicKey,
      Buffer.from(headers['X-Portwing-Signature'], 'base64url'),
    ),
  ).toBe(true);
}

function proxyResponse(status: number, headers: Headers = {}, data: unknown = Buffer.alloc(0)) {
  return { status, headers, data };
}

function infoResponse(data: Record<string, unknown>, status = 200, headers: Headers = {}) {
  return { status, data, headers };
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function idleStream() {
  return { data: { on: vi.fn(), destroy: vi.fn() } };
}

describe('constructor', () => {
  test('tags its log lines with the agent name', () => {
    makeClient({}, 'kitchen');

    expect(mockLogChild).toHaveBeenCalledWith({ component: expect.stringContaining('kitchen') });
  });

  test('an unusable rotation directory is reported against the agent that configured it', () => {
    expect(() => signedClient({ rotationdir: '   ' })).toThrow(/^a1 signing credential directory/);
  });

  test('accepts a plain HTTP agent that has no shared secret at all', () => {
    expect(() => makeClient({ secret: undefined })).not.toThrow();
  });

  test('sends the configured CA, certificate and key with each request', async () => {
    const directory = temporaryDirectory();
    const file = (name: string) => {
      const target = path.join(directory, name);
      fs.writeFileSync(target, `${name}-bytes`);
      return target;
    };
    const client = makeClient({ cafile: file('ca'), certfile: file('cert'), keyfile: file('key') });
    vi.mocked(axios.get).mockResolvedValue({ data: {} });

    await client.getWatcher('docker', 'local');

    const { httpsAgent } = (vi.mocked(axios.get).mock.calls[0] as Call)[1] as {
      httpsAgent: { options: Record<'ca' | 'cert' | 'key', Buffer> };
    };
    expect(httpsAgent.options.ca.toString()).toBe('ca-bytes');
    expect(httpsAgent.options.cert.toString()).toBe('cert-bytes');
    expect(httpsAgent.options.key.toString()).toBe('key-bytes');
  });

  test('token mode ignores a leftover signing key ID', async () => {
    const client = makeClient({ host: 'https://agent-host', secret: 's', signingkeyid: KEY_ID });
    vi.mocked(axios.get).mockResolvedValue({ data: {} });

    await client.getWatcher('docker', 'local');

    expect(headersOfGet()).toEqual({ 'X-Dd-Agent-Secret': 's' });
  });

  test('init opens the event stream', async () => {
    const client = makeClient();
    vi.mocked(axios).mockResolvedValue(idleStream() as never);

    await client.init();

    expect(axios).toHaveBeenCalledWith(expect.objectContaining({ url: `${BASE_URL}/api/events` }));
  });
});

describe('Docker API proxy to an edge agent', () => {
  function edgeClient(response: unknown = { statusCode: 200 }, supportsRequestBodyStream = false) {
    const client = makeClient();
    const adapter = {
      supportsRequestBodyStream,
      sendRequest: vi.fn().mockResolvedValue(response),
      sendStreamRequest: vi.fn().mockResolvedValue(response),
    };
    client.edgeAdapter = adapter as never;
    return { client, adapter };
  }

  test.each([
    ['/v1.44/exec/abc/start', true],
    ['/v1.44/containers/web/start', false],
    ['/v1.44/exec/abc/json', false],
  ])('%s is sent as a stream: %s', async (target, streaming) => {
    const { client, adapter } = edgeClient();

    await client.requestDockerApi('POST', target);

    expect(adapter.sendStreamRequest).toHaveBeenCalledTimes(streaming ? 1 : 0);
    expect(adapter.sendRequest).toHaveBeenCalledTimes(streaming ? 0 : 1);
  });

  test('hands a Buffer body back without copying it', async () => {
    const body = Buffer.from('layer-bytes');
    const { client } = edgeClient({ statusCode: 200, body });

    const response = await client.requestDockerApi('GET', '/v1.44/info');

    expect(response.body).toBe(body);
  });

  test.each(['content-type: text/plain', 7])(
    'ignores headers that are not an object (%j)',
    async (headers) => {
      const { client } = edgeClient({ statusCode: 200, headers });

      const response = await client.requestDockerApi('GET', '/v1.44/info');

      expect(response.headers).toEqual({});
    },
  );

  test.each([false, true])(
    'sends no body for an empty Buffer (body stream support: %s)',
    async (supportsStream) => {
      const { client, adapter } = edgeClient({ statusCode: 200 }, supportsStream);

      await client.requestDockerApi('POST', '/v1.44/containers/create', {}, Buffer.alloc(0));

      expect(adapter.sendRequest).toHaveBeenCalledWith(
        'POST',
        '/v1.44/containers/create',
        {},
        undefined,
      );
    },
  );

  test.each([
    ['a string', 'OK'],
    ['a function', Object.assign(() => undefined, { statusCode: 200 })],
  ])('rejects %s in place of a response frame', async (_label, frame) => {
    const { client } = edgeClient(frame);

    await expect(client.requestDockerApi('GET', '/v1.44/info')).rejects.toThrow(
      /Malformed Docker API response from/,
    );
  });
});

describe('Docker API proxy to a standard agent', () => {
  test.each([
    '/_portwing/auth/rotation',
    '/_portwing/auth/rotation/prepare',
    '/v1.44/../_portwing/auth/%72otation/commit?force=1',
  ])('refuses the credential rotation namespace (%s)', async (target) => {
    const client = makeClient();

    await expect(client.requestDockerApi('POST', target)).rejects.toThrow('reserved');
    expect(axios).not.toHaveBeenCalled();
  });

  /** Runs the request's own transport over a socket that is already connected. */
  function failAfterConnect(error: unknown) {
    vi.mocked(axios).mockImplementationOnce(
      ((config: any) =>
        new Promise((_resolve, reject) => {
          const request = config.transport.request(
            {
              protocol: 'http:',
              hostname: '127.0.0.1',
              port: 1,
              path: '/',
              createConnection: () => new net.Socket(),
            },
            () => undefined,
          );
          request.on('error', () => undefined);
          request.once('socket', () => {
            reject(error);
            request.destroy();
          });
        })) as never,
    );
  }

  test('passes a connected failure that is not a timeout through unchanged', async () => {
    const client = makeClient();
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    failAfterConnect(reset);

    const failure = await client.requestDockerApi('GET', '/v1.44/info').catch((e) => e);

    expect(failure).toBe(reset);
    expect(failure.requestConnected).toBe(true);
  });

  test.each([null, undefined])('rethrows a connected rejection of %s as is', async (reason) => {
    const client = makeClient();
    failAfterConnect(reason);

    await expect(client.requestDockerApi('GET', '/v1.44/info')).rejects.toBe(reason);
  });

  test('rethrows a null rejection made before any connection', async () => {
    const client = makeClient();
    vi.mocked(axios).mockRejectedValue(null);

    await expect(client.requestDockerApi('GET', '/v1.44/info')).rejects.toBeNull();
  });

  test.each([200, 502])(
    'a %i carrying the agent timeout code is returned, not thrown',
    async (status) => {
      const client = makeClient();
      vi.mocked(axios).mockResolvedValue(
        proxyResponse(status, { 'x-portwing-code': 'request_timeout' }) as never,
      );

      await expect(client.requestDockerApi('GET', '/v1.44/info')).resolves.toMatchObject({
        statusCode: status,
      });
    },
  );
});

describe('request signing', () => {
  test.each([
    ['Buffer', Buffer.from([0, 255, 1, 2])],
    ['Uint8Array', new Uint8Array([0, 255, 1, 2])],
    // Outside the declared type, but axios sends a string unquoted.
    ['string', 'raw=1'],
  ])('signs the raw bytes of a %s body', async (_label, body) => {
    const client = signedClient();
    vi.mocked(axios).mockResolvedValue(proxyResponse(200) as never);

    await client.requestDockerApi('POST', '/v1.44/build', {}, body as Buffer);

    const { headers } = vi.mocked(axios).mock.calls[0][0] as unknown as { headers: Headers };
    expectSigned(headers, 'POST', '/v1.44/build', Buffer.from(body));
  });

  test('signs Portwing handshake requests without reading the controller-owned update', async () => {
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue({ data: [] });
    const release = trackInFlightRemoteOperation('a1', 'op 1');

    try {
      await client.handshake();

      expect(axios.get).toHaveBeenCalledTimes(3);
    } finally {
      release();
    }
    const targets = ['/api/containers', '/api/watchers', '/api/triggers'];
    for (const [index, target] of targets.entries()) {
      expect(vi.mocked(axios.get).mock.calls[index][0]).toBe(`${BASE_URL}${target}`);
      expectSigned(headersOfGet(index), 'GET', target);
    }
  });

  describe('with managed key rotation', () => {
    function rotatingClient() {
      const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
      const keyId = createHash('sha256').update(raw).digest('hex').slice(0, 16);
      const client = signedClient({ signingkeyid: keyId, rotationdir: temporaryDirectory() });
      return { client, keyId };
    }

    test('reports the active key', () => {
      const { client, keyId } = rotatingClient();

      expect(client.getSigningKeyRotationStatus()).toStrictEqual({
        enabled: true,
        root_key_id: keyId,
        current_key_id: keyId,
      });
    });

    test('keeps a pending rotation when the signed transport cannot reach the agent', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const { client, keyId } = rotatingClient();
      vi.mocked(axios.request).mockRejectedValueOnce(new Error('Agent offline'));

      await expect(client.rotateSigningKey('rotate')).rejects.toThrow('Agent offline');
      expect(client.getSigningKeyRotationStatus()).toMatchObject({
        enabled: true,
        current_key_id: keyId,
        pending_key_id: expect.any(String),
      });
    });

    test('signs rotation requests for the pinned agent ID', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const { client, keyId } = rotatingClient();
      vi.mocked(axios.request).mockResolvedValue({
        status: 200,
        data: { root_key_id: keyId, current_key_id: keyId },
      });

      await client.rotateSigningKey('abort');

      const { headers } = vi.mocked(axios.request).mock.calls[0][0] as { headers: Headers };
      expect(headers['X-Portwing-Signature-Version']).toBe('3');
      expect(headers['X-Portwing-Audience']).toBe(AGENT_ID);
    });
  });
});

describe('failed log downloads', () => {
  const options = { tail: 10, since: 0, timestamps: false };

  test.each([null, undefined])('rethrows a rejection of %s as is', async (reason) => {
    const client = makeClient();
    vi.mocked(axios.get).mockRejectedValue(reason);

    const failure = await client.getContainerLogs('c1', options).catch((e) => ({ thrown: e }));

    expect(failure).toEqual({ thrown: reason });
    expect(failure.thrown).not.toBeInstanceOf(AgentResponseTooLargeError);
  });
});

describe('inventory refresh', () => {
  async function inventoryClient(descriptor: Record<string, unknown> = {}) {
    const client = makeClient();
    client.isConnected = true;
    await client.handleComponentSync(
      [
        {
          type: 'docker',
          name: 'w',
          configuration: {},
          metadata: { inventoryRefreshSupported: true },
          ...descriptor,
        },
      ],
      [],
    );
    return client;
  }

  test.each([
    ['the connection is down', (client: AgentClient) => void (client.isConnected = false)],
    ['the client is stopped', (client: AgentClient) => client.stop()],
  ])('reports a disconnect ahead of missing support when %s', async (_label, disconnect) => {
    const client = await inventoryClient();
    disconnect(client);

    await expect(client.refreshInventory('docker', 'unknown')).rejects.toMatchObject({
      status: 503,
      message: expect.stringMatching(/disconnected/),
    });
  });

  test('says a watcher without support does not have it', async () => {
    const client = await inventoryClient();

    await expect(client.refreshInventory('docker', 'unknown')).rejects.toMatchObject({
      status: 501,
      message: expect.stringMatching(/not supported/),
    });
  });

  test.each([
    ['a docker watcher', { name: 'a.b' }, 'docker.a', 'b'],
    ['another watcher type', { type: 'docker.a', name: 'b' }, 'docker', 'a.b'],
  ])(
    'does not lend the support of %s to a look-alike id',
    async (_label, descriptor, type, name) => {
      const client = await inventoryClient(descriptor);

      expect(client.isInventoryRefreshSupported(type, name)).toBe(false);
    },
  );

  test.each([
    ['nothing at all (null)', null],
    ['nothing at all (undefined)', undefined],
    ['an error without a response', new Error('boom')],
    ['a status with no inventory meaning', { response: { status: 418 } }],
  ])('turns %s into a generic failure', async (_label, rejection) => {
    const client = await inventoryClient();
    vi.mocked(axios.post).mockRejectedValue(rejection);

    await expect(client.refreshInventory('docker', 'w')).rejects.toMatchObject({
      status: 500,
      message: expect.stringMatching(/failed/),
    });
  });

  test('applies nothing when the connection drops while the agent is answering', async () => {
    const client = await inventoryClient();
    const answer = deferred();
    vi.mocked(axios.post).mockReturnValue(answer.promise as never);

    const refresh = client.refreshInventory('docker', 'w', { operationId: 'refresh-1' });
    await vi.waitFor(() => expect(axios.post).toHaveBeenCalled());
    client.isConnected = false;
    answer.resolve({
      data: {
        context: {
          origin: 'inventory',
          operationId: 'refresh-1',
          source: { type: 'docker', name: 'w' },
        },
        containers: [createContainerFixture({ id: 'c1', watcher: 'w' })],
        removedIds: [],
        errors: [],
        authoritative: true,
      },
    });

    await expect(refresh).resolves.toMatchObject({ authoritative: false });
    expect(storeContainer.insertContainer).not.toHaveBeenCalled();
  });
});

describe('agent ID pin', () => {
  test('refusing to clear a token agent names the agent', async () => {
    const client = makeClient({ host: 'https://agent-host', secret: 's' }, 'attic');

    await expect(client.clearAudiencePin()).rejects.toThrow(/attic.*pin/);
  });

  test('clearing with nothing pinned names no previous ID', async () => {
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue(infoResponse({}));

    await expect(client.clearAudiencePin()).resolves.toStrictEqual({});
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(/pin for a1$/));
  });

  test('logs the agent ID it pins', async () => {
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue(infoResponse({ agentId: AGENT_ID, v3: true }));

    await client.clearAudiencePin();

    expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining(AGENT_ID));
  });

  test('pins when the v3 confirmation does not repeat the agent ID', async () => {
    const client = signedClient();
    vi.mocked(axios.get)
      .mockResolvedValueOnce(infoResponse({ agentId: AGENT_ID, v3: true }))
      .mockResolvedValueOnce(infoResponse({}));

    await expect(client.clearAudiencePin()).resolves.toStrictEqual({ audience: AGENT_ID });
    expect(pinStore.set).toHaveBeenCalledWith('a1', AGENT_ID);
  });

  test('a mismatch found while clearing is an answer: the old pin stays cleared', async () => {
    pinStore.get.mockReturnValue(AGENT_ID);
    const client = signedClient();
    vi.mocked(axios.get)
      .mockResolvedValueOnce(infoResponse({ agentId: AGENT_ID, v3: true }))
      .mockResolvedValueOnce(infoResponse({ agentId: OTHER_ID, v3: true }));

    await expect(client.clearAudiencePin()).resolves.toStrictEqual({ previous: AGENT_ID });
    expect(client.audiencePin).toBeUndefined();
    expect(pinStore.set).not.toHaveBeenCalled();
    await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
      AudienceMismatchError,
    );
  });

  test.each([
    [
      'answers',
      (first: ReturnType<typeof deferred>) =>
        first.resolve(infoResponse({ agentId: OTHER_ID, v3: true })),
    ],
    ['fails', (first: ReturnType<typeof deferred>) => first.reject(new Error('socket hang up'))],
  ])(
    'a clear overtaken by a second clear does not restore the old pin when its lookup %s',
    async (_label, settleFirst) => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = signedClient();
      const first = deferred();
      const second = deferred();
      vi.mocked(axios.get)
        .mockReturnValueOnce(first.promise as never)
        .mockReturnValueOnce(second.promise as never)
        .mockResolvedValue(infoResponse({ agentId: OTHER_ID, v3: true }));

      const overtaken = client.clearAudiencePin();
      const overtaking = client.clearAudiencePin();
      settleFirst(first);

      await expect(overtaken).resolves.toStrictEqual({ previous: AGENT_ID });
      expect(client.audiencePin).toBeUndefined();
      expect(pinStore.set).not.toHaveBeenCalled();
      second.resolve(infoResponse({}));
      await overtaking;
    },
  );

  test('a clear succeeds when another check pins the agent before its own lookup fails', async () => {
    pinStore.get.mockReturnValue(AGENT_ID);
    const client = signedClient();
    const own = deferred();
    vi.mocked(axios.get)
      .mockReturnValueOnce(own.promise as never)
      .mockResolvedValue(infoResponse({ agentId: OTHER_ID, v3: true }));
    vi.mocked(axios).mockResolvedValue(idleStream() as never);

    const clearing = client.clearAudiencePin();
    client.startSse();
    await vi.waitFor(() => expect(client.audiencePin?.agentId).toBe(OTHER_ID));
    own.reject(new Error('socket hang up'));

    await expect(clearing).resolves.toStrictEqual({ previous: AGENT_ID, audience: OTHER_ID });
    expect(client.audiencePin).toEqual({ agentId: OTHER_ID, source: 'pin' });
  });

  test('a reconnect after a mismatch stop sends the agent nothing', async () => {
    pinStore.get.mockReturnValue(AGENT_ID);
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue(infoResponse({ agentId: OTHER_ID, v3: true }));
    client.startSse();
    await vi.waitFor(() =>
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('not opened')),
    );
    vi.mocked(axios.get).mockClear();
    mockLog.error.mockClear();

    client.startSse();

    await vi.waitFor(() =>
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('not opened')),
    );
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test.each([199, 300, 500])(
    'an info answer of %i without a reason leaves a recorded refusal in place',
    async (status) => {
      const client = signedClient();
      vi.mocked(axios).mockResolvedValueOnce(
        proxyResponse(401, { 'x-portwing-reason': 'signature-locked' }) as never,
      );
      await client.requestDockerApi('GET', '/v1.44/info');
      vi.mocked(axios).mockReturnValue(new Promise(() => undefined) as never);
      vi.mocked(axios.get).mockResolvedValue(infoResponse({}, status));

      client.startSse();
      await vi.waitFor(() => expect(axios).toHaveBeenCalledTimes(2));

      expect(client.authFailure?.reason).toBe('signature-locked');
    },
  );

  test.each([199, 300])('does not pin from an info answer of %i', async (status) => {
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue(infoResponse({ agentId: AGENT_ID, v3: true }, status));
    vi.mocked(axios).mockResolvedValue(idleStream() as never);

    client.startSse();
    await vi.waitFor(() => expect(axios).toHaveBeenCalled());

    expect(pinStore.set).not.toHaveBeenCalled();
    expect(client.audiencePin).toBeUndefined();
  });

  test('an audience-mismatch reason cannot stop an agent that has no pin', async () => {
    const client = signedClient();
    vi.mocked(axios.get).mockResolvedValue(
      infoResponse({}, 401, { 'x-portwing-reason': 'audience-mismatch' }),
    );
    vi.mocked(axios).mockReturnValue(new Promise(() => undefined) as never);

    client.startSse();
    await vi.waitFor(() => expect(axios).toHaveBeenCalled());

    vi.mocked(axios.get).mockResolvedValue({ data: {} });
    await client.getWatcher('docker', 'local');
    expectSigned(headersOfGet(), 'GET', '/api/watchers/docker/local');
  });
});

describe('approved digest mismatch audit', () => {
  const approvedDigest = { digest: `sha256:${'a'.repeat(64)}` };
  const mismatch = {
    response: {
      status: 409,
      data: {
        details: {
          reason: 'approved-digest-mismatch',
          expected: approvedDigest.digest,
          actual: `sha256:${'b'.repeat(64)}`,
        },
      },
    },
  };

  async function refusedBatch(containers: Record<string, unknown>[]) {
    const client = makeClient({}, 'garage');
    vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
    await client.handleEvent('dd:ack', {
      version: '1.0.0',
      capabilities: [CAPABILITY_UPDATE_DIGEST],
    });
    vi.mocked(axios.post).mockRejectedValue(mismatch);
    await expect(
      client.runRemoteTriggerBatch(containers as never, 'docker', 'update'),
    ).rejects.toThrow('digest');
  }

  test('records one entry per digest-bound container, naming the agent and both digests', async () => {
    await refusedBatch([
      { id: 'c1', name: 'web', watcher: 'docker', image: { name: 'repo/web' }, approvedDigest },
      { id: 'c2', name: 'db', watcher: 'docker', image: { name: 'repo/db' } },
    ]);

    expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);
    const [entry] = vi.mocked(auditStore.insertAudit).mock.calls[0];
    expect(entry).toMatchObject({
      // The audit store assigns ids to entries that arrive without one.
      id: '',
      containerName: 'docker_web',
      containerImage: 'repo/web',
    });
    expect(entry.details).toContain('garage');
    expect(entry.details).toContain(approvedDigest.digest);
    expect(entry.details).toContain(mismatch.response.data.details.actual);
  });

  test('records a container that reports no image', async () => {
    await refusedBatch([{ id: 'c1', name: 'web', watcher: 'docker', approvedDigest }]);

    expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).not.toHaveBeenCalledWith(expect.stringContaining('Could not audit'));
  });
});

describe('ingesting a reported container', () => {
  const sbom = { documents: [{ spdxVersion: 'SPDX-2.3' }] };
  const base = { id: 'c1', name: 'web', watcher: 'docker' };

  test.each([
    ['security without any SBOM', { security: {} }],
    ['an SBOM and no image', { security: { sbom } }],
    ['an SBOM and an image without a digest', { security: { sbom }, image: {} }],
    ['an update SBOM and no scan result', { security: { updateSbom: sbom } }],
  ])('accepts %s', async (_label, extra) => {
    const client = makeClient();

    await client.processContainer({ ...base, ...extra } as never);

    expect(storeContainer.insertContainer).toHaveBeenCalledWith(
      expect.objectContaining({ security: extra.security }),
    );
  });

  test('offloads every SBOM to the same controller storage', async () => {
    const client = makeClient();

    await client.processContainer({ ...base, security: { sbom } } as never);
    await client.processContainer({ ...base, id: 'c2', security: { sbom } } as never);

    const [first, second] = vi.mocked(offloadSbomDocuments).mock.calls.map(([call]) => call);
    expect(second.storage).toBe(first.storage);
  });

  test('a failed scan with no result is stored without a channel history warning', async () => {
    const client = makeClient();

    await client.processContainer({ ...base, error: { message: 'scan failed' } } as never);

    expect(storeContainer.insertContainer).toHaveBeenCalled();
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('passes a report without a declared policy layer on as the agent sent it', async () => {
    const client = makeClient();
    vi.mocked(storeContainer.getContainer).mockReturnValue({
      ...base,
      agent: 'a1',
      updatePolicyOverrides: { skipTags: ['9'] },
    } as never);

    await client.processContainer({ ...base, updatePolicy: { skipTags: ['2'] } } as never);

    const [stored] = vi.mocked(storeContainer.updateContainer).mock.calls[0];
    expect(stored.updatePolicy).toEqual({ skipTags: ['2'] });
    expect(stored).not.toHaveProperty('updatePolicyDeclarative');
  });

  test('keeps agent values the controller has nothing of its own for', async () => {
    const client = makeClient();
    await client.handleComponentSync(
      [{ type: 'docker', name: 'docker', configuration: TRANSPORT }],
      [],
    );
    vi.mocked(storeContainer.getContainer).mockReturnValue({
      ...base,
      agent: 'a1',
      currentReleaseNotes: { title: 'controller' },
    } as never);

    await client.processContainer({ ...base, sourceRepo: 'github.com/example/web' } as never);

    const [stored] = vi.mocked(storeContainer.updateContainer).mock.calls[0];
    expect(stored.sourceRepo).toBe('github.com/example/web');
    expect(stored.currentReleaseNotes).toEqual({ title: 'controller' });
  });
});

describe('pruning on a container list', () => {
  const stored = (name: string) => ({ id: 'old', name, agent: 'a1', watcher: '' });

  async function prune(storedName: string, reported: Record<string, unknown>) {
    const client = makeClient();
    vi.mocked(storeContainer.getContainers).mockReturnValue([stored(storedName)] as never);
    await client.handleContainerSync([{ id: 'new', ...reported }] as never);
    expect(storeContainer.deleteContainer).toHaveBeenCalledTimes(1);
    return vi.mocked(storeContainer.deleteContainer).mock.calls[0][1];
  }

  test('an unscoped container reappearing under its name is a replacement', async () => {
    await expect(prune('web', { name: 'web' })).resolves.toEqual({ replacementExpected: true });
  });

  test('a same-named container under a watcher does not replace an unscoped one', async () => {
    await expect(prune('web', { name: 'web', watcher: 'docker' })).resolves.toEqual({
      identityChangeExpected: true,
      retainUpdatePolicy: true,
    });
  });

  test('an unnamed container never counts as the replacement of another', async () => {
    await expect(prune('', { name: '' })).resolves.toEqual({
      identityChangeExpected: true,
      retainUpdatePolicy: true,
    });
  });
});

describe('watcher snapshots after a live container event', () => {
  const live = { id: 'c1', name: 'web', watcher: 'docker' };
  const snapshot = (containers: unknown[]) => ({
    watcher: { type: 'docker', name: 'docker' },
    containers,
  });

  test('keeps the change the live event saw', async () => {
    const client = makeClient();
    await client.handleEvent('dd:container-added', { ...live });
    vi.mocked(storeContainer.getContainer).mockReturnValue({
      ...live,
      agent: 'a1',
      resultChanged: () => false,
    } as never);

    await client.handleEvent('dd:watcher-snapshot', snapshot([{ ...live }]));

    expect(event.emitContainerReports).toHaveBeenCalledWith([
      expect.objectContaining({ changed: true }),
    ]);
  });

  test('turns away an entry with neither id nor watcher', async () => {
    const client = makeClient();
    await client.handleEvent('dd:container-added', { ...live });

    await client.handleEvent('dd:watcher-snapshot', snapshot([{ name: 'ghost' }, { ...live }]));

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('without an id'));
    expect(mockLog.error).not.toHaveBeenCalled();
  });
});

describe('container list and component sync', () => {
  test('an empty edge container list is not reported as a failed batch', async () => {
    const client = makeClient();

    await client.handleContainerSync([]);

    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('a trigger descriptor never brings a synthetic update trigger with it', async () => {
    const client = makeClient();

    await client.handleComponentSync(
      [],
      [{ type: 'docker', name: 'update', configuration: TRANSPORT }],
    );

    expect(registry.registerComponent).toHaveBeenCalledTimes(1);
  });

  test('the synthetic update trigger is itself configured for controller transport', async () => {
    const client = makeClient();

    await client.handleComponentSync(
      [{ type: 'docker', name: 'docker', configuration: TRANSPORT }],
      [],
    );

    const trigger = vi
      .mocked(registry.registerComponent)
      .mock.calls.map(([component]) => component)
      .find((component) => component.kind === 'trigger');
    expect(usesControllerDockerTransport('docker', trigger?.configuration)).toBe(true);
  });
});

describe('update lifecycle events', () => {
  const own = { id: 'c1', name: 'web', watcher: 'docker', agent: 'a1' };

  function storeHolds(...containers: Record<string, unknown>[]) {
    vi.mocked(storeContainer.getContainers).mockImplementation(((query?: { agent?: string }) =>
      containers.filter((c) => !query?.agent || c.agent === query.agent)) as never);
    // The SQLite store cannot look up anything but a string id.
    vi.mocked(storeContainer.getContainer).mockImplementation((id) => {
      if (typeof id !== 'string') throw new TypeError('cannot bind a non-string id');
      return containers.find((c) => c.id === id) as never;
    });
  }

  test('emits for one of its own containers without looking up absent ids', async () => {
    storeHolds(own);
    const client = makeClient();

    await client.handleEvent('dd:update-applied', { containerName: 'docker_web' });

    expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith({
      containerName: 'docker_web',
      container: own,
    });
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('names the agent and the container it could not resolve', async () => {
    storeHolds(own);
    const client = makeClient({}, 'cellar');

    await client.handleEvent('dd:update-applied', 'docker_ghost');

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(/cellar.*docker_ghost/));
    expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test.each([
    ['a function', Object.assign(() => undefined, { containerName: 'docker_web' })],
    ['an empty name', { containerName: '', container: { id: '', name: 'x', watcher: 'docker' } }],
    ['a numeric name', { containerName: 42, container: { id: 42, name: 'x', watcher: 'docker' } }],
  ])('ignores an applied payload that is %s', async (_label, payload) => {
    storeHolds(own);
    const client = makeClient();

    await client.handleEvent('dd:update-applied', payload);

    expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('accepts a recreated container beside unrelated and same-named own rows', async () => {
    storeHolds(
      { id: 'mine', name: 'web', watcher: 'docker', agent: 'a1' },
      { id: 'theirs', name: 'db', watcher: 'docker', agent: 'a2' },
    );
    const client = makeClient();

    await client.handleEvent('dd:update-applied', {
      containerName: 'new-id',
      container: { id: 'new-id', name: 'web', watcher: 'docker' },
    });

    expect(event.emitContainerUpdateApplied).toHaveBeenCalledWith(
      expect.objectContaining({ container: expect.objectContaining({ id: 'new-id' }) }),
    );
  });

  test.each([
    ['  2026-01-02T03:04:05.000Z  ', '2026-01-02T03:04:05.000Z'],
    ['   ', undefined],
  ])('normalizes a batch timestamp of %j', async (timestamp, expected) => {
    const client = makeClient();
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00.000Z') });

    try {
      await client.handleEvent('dd:batch-update-completed', {
        batchId: 'b1',
        total: 0,
        succeeded: 0,
        failed: 0,
        durationMs: 1,
        items: [],
        timestamp,
      });
    } finally {
      vi.useRealTimers();
    }

    expect(event.emitBatchUpdateCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ timestamp: expected ?? '2026-06-01T00:00:00.000Z' }),
    );
  });
});
