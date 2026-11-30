import { verify as cryptoVerify, generateKeyPairSync } from 'node:crypto';
import axios from 'axios';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';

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

const pinStore = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() }));
vi.mock('./portwing-audience.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portwing-audience.js')>()),
  getAudiencePinStore: () => pinStore,
}));

import { AgentClient } from './AgentClient.js';
import { bodySha256Hex, buildCanonicalMessageV3 } from './ed25519-signer.js';
import { AudienceMismatchError, AudiencePinUnavailableError } from './portwing-audience.js';

const KEY_ID = 'deadbeefcafef00d';
const AGENT_ID = 'agent-a-0123456789abcdef0123456789abcdef';
const OTHER_ID = 'agent-b-fedcba9876543210fedcba9876543210';

describe('AgentClient signature v3 audience', () => {
  let privateKeyPem: string;
  let publicKey: ReturnType<typeof generateKeyPairSync<'ed25519'>>['publicKey'];

  beforeAll(() => {
    const pair = generateKeyPairSync('ed25519');
    publicKey = pair.publicKey;
    privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    pinStore.get.mockReturnValue(undefined);
  });

  function makeClient(overrides: Record<string, unknown> = {}) {
    return new AgentClient('edge', {
      host: 'agent-host',
      port: 3001,
      secret: '',
      authmode: 'ed25519',
      signingkeyid: KEY_ID,
      signingkey: privateKeyPem,
      ...overrides,
    });
  }

  function info(body: Record<string, unknown>, status = 200, headers = {}) {
    return { status, data: body, headers };
  }

  function headersOfCall(call: unknown[]) {
    return (call[1] as { headers: Record<string, string> }).headers;
  }

  function expectV3(
    headers: Record<string, string>,
    audience: string,
    method: string,
    path: string,
  ) {
    expect(headers['X-Portwing-Signature-Version']).toBe('3');
    expect(headers['X-Portwing-Audience']).toBe(audience);
    const canonical = buildCanonicalMessageV3(
      audience,
      method,
      path,
      bodySha256Hex(Buffer.alloc(0)),
      Number(headers['X-Portwing-Timestamp']),
      headers['X-Portwing-Nonce'],
    );
    expect(
      cryptoVerify(
        null,
        Buffer.from(canonical, 'utf8'),
        publicKey,
        Buffer.from(headers['X-Portwing-Signature'], 'base64url'),
      ),
    ).toBe(true);
  }

  async function settle() {
    await vi.waitFor(() => expect(axios).toHaveBeenCalled());
  }

  describe('starting state', () => {
    test('signs version 2 with no pin and no override', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      expect(headersOfCall(axios.get.mock.calls[0])['X-Portwing-Signature-Version']).toBe('2');
    });

    test('signs version 3 for a pin saved by an earlier accepted v3 request', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      expectV3(
        headersOfCall(axios.get.mock.calls[0]),
        AGENT_ID,
        'GET',
        '/api/watchers/docker/local',
      );
      expect(pinStore.get).toHaveBeenCalledWith('edge');
    });

    test('the operator audience override wins over a saved pin', async () => {
      pinStore.get.mockReturnValue(OTHER_ID);
      const client = makeClient({ audience: AGENT_ID });
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      expect(headersOfCall(axios.get.mock.calls[0])['X-Portwing-Audience']).toBe(AGENT_ID);
    });

    test('rejects an override outside the agent ID rule', () => {
      expect(() => makeClient({ audience: 'Bad_ID' })).toThrow(/invalid audience/);
    });

    test('token mode never touches the pin store', () => {
      new AgentClient('plain', { host: 'https://h', port: 1, secret: 's' });
      expect(pinStore.get).not.toHaveBeenCalled();
    });

    test('an unreadable pin file stops signing instead of falling back to v2', async () => {
      pinStore.get.mockImplementation(() => {
        throw new Error('Unexpected token');
      });
      const client = makeClient();
      await expect(client.getWatcher('docker', 'local')).rejects.toThrow(/pin file is unreadable/);
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('first contact', () => {
    test('reads the ID with v2, confirms v3, pins it and then signs v3', async () => {
      const client = makeClient();
      axios.get
        .mockResolvedValueOnce(info({ agentId: AGENT_ID, v3: true }))
        .mockResolvedValueOnce(info({ agentId: AGENT_ID, v3: true }))
        .mockResolvedValue({ data: {} });
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });

      client.startSse();
      await settle();

      const [first, second] = axios.get.mock.calls;
      expect(first[0]).toBe('http://agent-host:3001/_portwing/info');
      expect(headersOfCall(first)['X-Portwing-Signature-Version']).toBe('2');
      expectV3(headersOfCall(second), AGENT_ID, 'GET', '/_portwing/info');
      expect(pinStore.set).toHaveBeenCalledWith('edge', AGENT_ID);

      expectV3(axios.mock.calls[0][0].headers, AGENT_ID, 'GET', '/api/events');
      client.stop();
    });

    test('does not open the stream when stopped while the agent ID is being checked', async () => {
      const client = makeClient();
      let release!: (value: unknown) => void;
      axios.get.mockReturnValue(new Promise((resolve) => (release = resolve)));
      client.startSse();
      client.stop();
      release(info({ agentId: AGENT_ID }));
      await vi.waitFor(() => expect(mockLog.info).toHaveBeenCalled());
      expect(axios).not.toHaveBeenCalled();
    });

    test('the info request accepts any status so refusal reasons can be read', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      const config = axios.get.mock.calls[0][1] as { validateStatus(status: number): boolean };
      expect(config.validateStatus(401)).toBe(true);
    });

    test('an agent without v3 stays on v2 and nothing is pinned', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(
        info({ agentId: 'Agent_ID', v3: false, v3Reason: 'agent-id-not-v3-compatible' }),
      );
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('2');
      expect(mockLog.info).toHaveBeenCalledWith(
        expect.stringContaining('agent-id-not-v3-compatible'),
      );
    });

    test('an agent without v3 and no stated reason logs no reason', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(mockLog.info).toHaveBeenCalledWith(
        expect.stringMatching(/does not offer signature v3; signing with v2$/),
      );
    });

    test('a failed info request keeps v2 and pins nothing', async () => {
      const client = makeClient();
      axios.get.mockRejectedValue(new Error('connect ECONNREFUSED'));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('2');
    });

    test('a non-2xx info response is reported with its reason and pins nothing', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(
        info({}, 401, { 'x-portwing-reason': 'signature-version-too-low' }),
      );
      axios.mockReturnValue(new Promise(() => {}));
      client.startSse();
      await settle();
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('status 401 (signature-version-too-low: the agent requires'),
      );
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(client.authFailure).toMatchObject({
        reason: 'signature-version-too-low',
        message: expect.stringContaining('SIGNATURE_MIN_VERSION'),
      });
    });

    test('a non-2xx info response without a reason header still reports the status', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue({ status: 500, data: {} });
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(/status 500\)$/));
    });

    test('a confirmation that reports another ID stops signing and pins nothing', async () => {
      const client = makeClient();
      axios.get
        .mockResolvedValueOnce(info({ agentId: AGENT_ID, v3: true }))
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      expect(pinStore.set).not.toHaveBeenCalled();
      await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
        AudienceMismatchError,
      );
    });

    test('a v3 refusal after the v2 read leaves the client on v2', async () => {
      const client = makeClient();
      axios.get
        .mockResolvedValueOnce(info({ agentId: AGENT_ID, v3: true }))
        .mockResolvedValueOnce(info({}, 401, { 'x-portwing-reason': 'state-not-writable' }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('2');
    });
  });

  describe('a pinned agent', () => {
    beforeEach(() => {
      pinStore.get.mockReturnValue(AGENT_ID);
    });

    test('is checked with a v3 info request and keeps signing v3', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: true }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expectV3(headersOfCall(axios.get.mock.calls[0]), AGENT_ID, 'GET', '/_portwing/info');
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(pinStore.set).not.toHaveBeenCalled();
    });

    test('never falls back to v2 when info later says v3 is unavailable', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(
        info({ agentId: AGENT_ID, v3: false, v3Reason: 'state-not-writable' }),
      );
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('3');
    });

    test('keeps v3 after an invalid-signature response', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'invalid-signature' }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('3');
    });

    test('stops signing when the agent reports a different ID', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: OTHER_ID, v3: true }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining('SSE Connection not opened'),
        ),
      );
      expect(axios).not.toHaveBeenCalled();
      axios.get.mockClear();
      await expect(client.getWatcher('docker', 'local')).rejects.toThrow(OTHER_ID);
      expect(axios.get).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('portwing-audience-pins.json'),
      );
      client.stop();
    });

    test('stops signing on an audience-mismatch refusal', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'audience-mismatch' }));
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
        AudienceMismatchError,
      );
      client.stop();
    });

    test('a pinned agent with no ID in its answer is not treated as a mismatch', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({}));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(mockLog.error).not.toHaveBeenCalled();
    });

    test('a failed check keeps the pin and v3', async () => {
      const client = makeClient();
      axios.get.mockRejectedValue(new Error('timeout'));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      expect(axios.mock.calls[0][0].headers['X-Portwing-Signature-Version']).toBe('3');
    });
  });

  describe('agent errors carry the X-Portwing-Reason', () => {
    test('a refused SSE connection logs what the reason means and exposes it', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: false }));
      axios.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 401'), {
          response: { status: 401, headers: { 'x-portwing-reason': 'signature-locked' } },
        }),
      );
      client.startSse();
      await vi.waitFor(() =>
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining(`portwing signature-lock clear ${KEY_ID}`),
        ),
      );
      expect(client.authFailure).toEqual({
        reason: 'signature-locked',
        message: expect.stringContaining('signature-locked: this key already signed'),
        at: expect.any(String),
      });
      client.stop();
    });

    test('an accepted SSE connection clears the recorded reason', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await settle();
      await vi.waitFor(() => expect(client.authFailure).toBeUndefined());
      client.stop();
    });

    test('an error without a reason is reported as is and records nothing', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: false }));
      axios.mockRejectedValue(new Error('connect ECONNREFUSED'));
      client.startSse();
      await vi.waitFor(() =>
        expect(mockLog.error).toHaveBeenCalledWith(
          'SSE Connection failed: connect ECONNREFUSED. Retrying...',
        ),
      );
      expect(client.authFailure).toBeUndefined();
      client.stop();
    });

    test('a 401 from the Docker API proxy records the reason and passes the response on', async () => {
      const client = makeClient();
      axios.mockResolvedValue({
        status: 401,
        headers: { 'x-portwing-reason': 'signature-locked' },
        data: Buffer.alloc(0),
      });
      const response = await client.requestDockerApi('GET', '/containers/json');
      expect(response.statusCode).toBe(401);
      expect(client.authFailure?.reason).toBe('signature-locked');
    });

    test('a Docker API 401 without a reason, or a 200, records nothing', async () => {
      const client = makeClient();
      axios.mockResolvedValue({ status: 401, headers: {}, data: Buffer.alloc(0) });
      await client.requestDockerApi('GET', '/containers/json');
      axios.mockResolvedValue({
        status: 200,
        headers: { 'x-portwing-reason': 'signature-locked' },
        data: Buffer.alloc(0),
      });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure).toBeUndefined();
    });

    test('a later accepted Docker API request clears the recorded refusal', async () => {
      const client = makeClient();
      axios.mockResolvedValue({
        status: 401,
        headers: { 'x-portwing-reason': 'signature-version-too-low' },
        data: Buffer.alloc(0),
      });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure?.reason).toBe('signature-version-too-low');
      axios.mockResolvedValue({ status: 200, headers: {}, data: Buffer.alloc(0) });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure).toBeUndefined();
    });

    test('a Docker API 401 without a reason leaves a recorded refusal alone', async () => {
      const client = makeClient();
      axios.mockResolvedValue({
        status: 401,
        headers: { 'x-portwing-reason': 'signature-locked' },
        data: Buffer.alloc(0),
      });
      await client.requestDockerApi('GET', '/containers/json');
      axios.mockResolvedValue({ status: 401, headers: {}, data: Buffer.alloc(0) });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure?.reason).toBe('signature-locked');
    });

    test.each([404, 204, 304])('a Docker API %i clears the recorded refusal', async (status) => {
      const client = makeClient();
      axios.mockResolvedValue({
        status: 401,
        headers: { 'x-portwing-reason': 'signature-locked' },
        data: Buffer.alloc(0),
      });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure).toBeDefined();
      axios.mockResolvedValue({ status, headers: {}, data: Buffer.alloc(0) });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure).toBeUndefined();
    });

    test.each([429, 500, 502, 503, 504])(
      'a Docker API %i from something in front of the agent leaves the recorded refusal alone',
      async (status) => {
        const client = makeClient();
        axios.mockResolvedValue({
          status: 401,
          headers: { 'x-portwing-reason': 'signature-locked' },
          data: Buffer.alloc(0),
        });
        await client.requestDockerApi('GET', '/containers/json');
        axios.mockResolvedValue({ status, headers: {}, data: Buffer.alloc(0) });
        await client.requestDockerApi('GET', '/containers/json');
        expect(client.authFailure?.reason).toBe('signature-locked');
      },
    );

    test('an accepted info read clears a recorded refusal even when the stream stays down', async () => {
      const client = makeClient();
      axios.mockResolvedValueOnce({
        status: 403,
        headers: { 'x-portwing-reason': 'audience-mismatch' },
        data: Buffer.alloc(0),
      });
      await client.requestDockerApi('GET', '/containers/json');
      expect(client.authFailure).toBeDefined();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: false }));
      axios.mockRejectedValue(new Error('connect ECONNREFUSED'));
      client.startSse();
      await vi.waitFor(() =>
        expect(mockLog.error).toHaveBeenCalledWith(
          'SSE Connection failed: connect ECONNREFUSED. Retrying...',
        ),
      );
      expect(client.authFailure).toBeUndefined();
      client.stop();
    });

    test('a failed handshake after dd:ack explains the reason', async () => {
      const client = makeClient();
      axios.get.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 401'), {
          response: { status: 401, headers: { 'x-portwing-reason': 'audience-mismatch' } },
        }),
      );
      (client as unknown as { handleAckEvent: (data: unknown) => void }).handleAckEvent({
        version: '1.0.0',
      });
      await vi.waitFor(() =>
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining(
            'Handshake failed after dd:ack: Request failed with status code 401 (audience-mismatch: ',
          ),
        ),
      );
    });
  });

  describe('audience pin reporting and clearing', () => {
    test('reports no pin before one exists', () => {
      expect(makeClient().audiencePin).toBeUndefined();
    });

    test('reports a saved pin and a configured override with their source', () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      expect(makeClient().audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      expect(makeClient({ audience: OTHER_ID }).audiencePin).toEqual({
        agentId: OTHER_ID,
        source: 'config',
      });
    });

    test('clearing forgets the pin, then pins whatever agent answers now', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }))
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      await expect(client.clearAudiencePin()).resolves.toEqual({
        previous: AGENT_ID,
        audience: OTHER_ID,
      });
      expect(pinStore.delete).toHaveBeenCalledWith('edge');
      expect(pinStore.set).toHaveBeenCalledWith('edge', OTHER_ID);
      expect(client.audiencePin).toEqual({ agentId: OTHER_ID, source: 'pin' });
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining(`was ${AGENT_ID}`));
      // The rediscovery read is signed v2 because nothing is pinned any more.
      expect(headersOfCall(axios.get.mock.calls[0])['X-Portwing-Signature-Version']).toBe('2');
    });

    test('clearing lifts the stop a mismatch put on signing', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
        AudienceMismatchError,
      );
      axios.get.mockResolvedValue(info({}));
      await client.clearAudiencePin();
      axios.get.mockResolvedValue({ data: {} });
      await expect(client.getWatcher('docker', 'local')).resolves.toBeDefined();
      client.stop();
    });

    test('clearing an agent that has no pin still rediscovers and reports no previous ID', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: false }));
      await expect(client.clearAudiencePin()).resolves.toEqual({});
    });

    test('clearing forgets a recorded refusal', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValueOnce(info({}, 401, { 'x-portwing-reason': 'audience-mismatch' }));
      client.startSse();
      await vi.waitFor(() => expect(client.authFailure).toBeDefined());
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: false }));
      await client.clearAudiencePin();
      expect(client.authFailure).toBeUndefined();
      client.stop();
    });

    test('clearing an agent that still holds the signature lock keeps the pin', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      const failure = await client.clearAudiencePin().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AudiencePinUnavailableError);
      expect(failure).toMatchObject({ code: 'locked' });
      expect((failure as Error).message).toContain(`portwing signature-lock clear ${KEY_ID}`);
      expect(pinStore.set).toHaveBeenCalledWith('edge', AGENT_ID);
      expect(client.audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      // Still signing v3 for the old ID, not stuck on v2.
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      expectV3(
        headersOfCall(axios.get.mock.calls.at(-1) as unknown[]),
        AGENT_ID,
        'GET',
        '/api/watchers/docker/local',
      );
    });

    test.each([
      ['times out', () => Promise.reject(new Error('timeout of 5000ms exceeded'))],
      ['answers 502 without a reason', () => Promise.resolve(info({}, 502))],
    ])('clearing keeps the pin when the agent ID lookup %s', async (_label, answer) => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockImplementation(answer);
      const failure = await client.clearAudiencePin().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AudiencePinUnavailableError);
      expect(failure).toMatchObject({ code: 'unconfirmed' });
      expect((failure as Error).message).toContain('pin was kept');
      expect(pinStore.set).toHaveBeenCalledWith('edge', AGENT_ID);
      expect(client.audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      axios.get.mockResolvedValue({ data: {} });
      await client.getWatcher('docker', 'local');
      expectV3(
        headersOfCall(axios.get.mock.calls.at(-1) as unknown[]),
        AGENT_ID,
        'GET',
        '/api/watchers/docker/local',
      );
    });

    test('clearing onto a replacement that refuses the v3 confirm drops the old pin and stays on v2', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }))
        .mockResolvedValueOnce(info({}, 401, { 'x-portwing-reason': 'state-not-writable' }));
      await expect(client.clearAudiencePin()).resolves.toEqual({ previous: AGENT_ID });
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(client.audiencePin).toBeUndefined();
      expect(client.authFailure?.reason).toBe('state-not-writable');
    });

    test.each([
      ['signature-version-too-low', 401],
      ['agent-id-not-persistent', 403],
    ])('a %s refusal of the lookup settles the clear on v2', async (reason, status) => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, status, { 'x-portwing-reason': reason }));
      await expect(client.clearAudiencePin()).resolves.toEqual({ previous: AGENT_ID });
      expect(client.audiencePin).toBeUndefined();
      expect(pinStore.set).not.toHaveBeenCalled();
    });

    test('an agent without an info route settles the clear on v2', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 404));
      await expect(client.clearAudiencePin()).resolves.toEqual({ previous: AGENT_ID });
      expect(client.audiencePin).toBeUndefined();
    });

    test.each([429, 500, 503])(
      'clearing keeps the pin when the lookup answers %i without a reason',
      async (status) => {
        pinStore.get.mockReturnValue(AGENT_ID);
        const client = makeClient();
        axios.get.mockResolvedValue(info({}, status));
        await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'unconfirmed' });
        expect(client.audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      },
    );

    test('a 5xx that carries a reason is an answer from the agent, so the clear settles', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 503, { 'x-portwing-reason': 'state-not-writable' }));
      await expect(client.clearAudiencePin()).resolves.toEqual({ previous: AGENT_ID });
      expect(client.audiencePin).toBeUndefined();
    });

    test('an unconfirmed clear keeps the mismatch stop that was already in place', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      axios.get.mockRejectedValue(new Error('socket hang up'));
      await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'unconfirmed' });
      await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
        AudienceMismatchError,
      );
      client.stop();
    });

    test('an unconfirmed clear with nothing pinned writes no pin', async () => {
      const client = makeClient();
      axios.get.mockRejectedValue(new Error('socket hang up'));
      await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'unconfirmed' });
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(client.audiencePin).toBeUndefined();
    });

    test('a lock refusal with nothing pinned reports it and writes no pin', async () => {
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'locked' });
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(client.audiencePin).toBeUndefined();
    });

    test('a refused clear keeps the mismatch stop that was already in place', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(mockLog.error).toHaveBeenCalled());
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'locked' });
      await expect(client.getWatcher('docker', 'local')).rejects.toBeInstanceOf(
        AudienceMismatchError,
      );
      client.stop();
    });

    test('a refused clear still reports the refusal it ran into', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      await client.clearAudiencePin().catch(() => undefined);
      expect(client.authFailure?.reason).toBe('signature-locked');
    });

    test('a refused clear survives a pin file that cannot be restored', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      pinStore.set.mockImplementation(() => {
        throw new Error('EACCES');
      });
      const client = makeClient();
      axios.get.mockResolvedValue(info({}, 401, { 'x-portwing-reason': 'signature-locked' }));
      await expect(client.clearAudiencePin()).rejects.toMatchObject({ code: 'locked' });
      expect(client.audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
      pinStore.set.mockReset();
    });

    test('a check that started before a clear cannot undo it', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      const client = makeClient();
      let finishStale: (value: unknown) => void = () => undefined;
      axios.get.mockReturnValueOnce(
        new Promise((resolve) => {
          finishStale = resolve;
        }),
      );
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(axios.get).toHaveBeenCalledTimes(1));
      axios.get
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }))
        .mockResolvedValueOnce(info({ agentId: OTHER_ID, v3: true }));
      await client.clearAudiencePin();
      expect(client.audiencePin).toEqual({ agentId: OTHER_ID, source: 'pin' });
      finishStale(info({}, 401, { 'x-portwing-reason': 'audience-mismatch' }));
      await vi.waitFor(() => expect(axios).toHaveBeenCalled());
      axios.get.mockResolvedValue({ data: {} });
      await expect(client.getWatcher('docker', 'local')).resolves.toBeDefined();
      client.stop();
    });

    test('a first-contact check that started before a clear does not write its pin', async () => {
      const client = makeClient();
      let finishStale: (value: unknown) => void = () => undefined;
      axios.get.mockReturnValueOnce(
        new Promise((resolve) => {
          finishStale = resolve;
        }),
      );
      axios.mockResolvedValue({ data: { on: vi.fn(), destroy: vi.fn() } });
      client.startSse();
      await vi.waitFor(() => expect(axios.get).toHaveBeenCalledTimes(1));
      axios.get.mockResolvedValue(info({ agentId: OTHER_ID, v3: true }));
      await client.clearAudiencePin();
      pinStore.set.mockClear();
      axios.get.mockResolvedValue(info({ agentId: AGENT_ID, v3: true }));
      finishStale(info({ agentId: AGENT_ID, v3: true }));
      await vi.waitFor(() => expect(axios).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pinStore.set).not.toHaveBeenCalled();
      expect(client.audiencePin).toEqual({ agentId: OTHER_ID, source: 'pin' });
      client.stop();
    });

    test('an ID set by DD_AGENT_<NAME>_AUDIENCE is not cleared here', async () => {
      const client = makeClient({ audience: AGENT_ID });
      const failure = await client.clearAudiencePin().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AudiencePinUnavailableError);
      expect(failure).toMatchObject({ code: 'configured' });
      expect((failure as Error).message).toContain('DD_AGENT_EDGE_AUDIENCE');
      expect(pinStore.delete).not.toHaveBeenCalled();
    });

    test('agents that do not sign per request have no pin to clear', async () => {
      const tokenClient = new AgentClient('plain', {
        host: 'https://agent-host',
        port: 3001,
        secret: 'secret',
      });
      await expect(tokenClient.clearAudiencePin()).rejects.toMatchObject({ code: 'unsupported' });
      const edgeClient = makeClient();
      edgeClient.edgeAdapter = {} as never;
      await expect(edgeClient.clearAudiencePin()).rejects.toMatchObject({ code: 'unsupported' });
      expect(pinStore.delete).not.toHaveBeenCalled();
    });

    test('a pin file that cannot be rewritten keeps the pin in memory', async () => {
      pinStore.get.mockReturnValue(AGENT_ID);
      pinStore.delete.mockImplementation(() => {
        throw new Error('EACCES');
      });
      const client = makeClient();
      await expect(client.clearAudiencePin()).rejects.toThrow('EACCES');
      expect(client.audiencePin).toEqual({ agentId: AGENT_ID, source: 'pin' });
      pinStore.delete.mockReset();
    });
  });
});
