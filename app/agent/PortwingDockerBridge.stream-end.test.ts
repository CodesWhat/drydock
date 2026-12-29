/**
 * A Docker response that Portwing Edge lost part way, followed from the
 * stream_end frame through the adapter and the bridge to a real Dockerode client.
 */
import Dockerode from 'dockerode';
import { readPullStream } from '../docker/pull-stream.js';
import { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
} from './EdgeAgentAdapter.mutants.test.helpers.js';
import { PortwingDockerBridge } from './PortwingDockerBridge.js';

vi.mock('./index.js', () => ({ addAgent: vi.fn(), removeAgent: vi.fn(), getAgent: vi.fn() }));
vi.mock('../event/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
}));

const PROGRESS = '{"status":"Pulling from library/nginx","id":"latest"}\r\n';

async function startEdgeBridge() {
  const ws = createMockWs();
  const adapter = new EdgeAgentAdapter(createMockClient() as unknown as AgentClient, ws);
  adapter.activate();
  const bridge = new PortwingDockerBridge({
    requestDockerApi: (...args) =>
      AgentClient.prototype.requestDockerApi.apply({ edgeAdapter: adapter }, args),
  });
  const endpoint = await bridge.start();

  /** Answers the next tunneled request with one chunk, then ends it. */
  async function answer(body: string, reason: string) {
    await vi.waitFor(() => expect(framesOfType(ws, 'request')).toHaveLength(1));
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    deliver(ws, 'response', { requestId, statusCode: 200, isStream: true });
    deliver(ws, 'stream', { requestId, data: Buffer.from(body).toString('base64') });
    deliver(ws, 'stream_end', { requestId, reason });
  }

  async function stop() {
    await bridge.stop();
    await adapter.onDisconnect();
  }

  return { endpoint, answer, stop };
}

test('the client gets a 502 and none of the partial body', async () => {
  const { endpoint, answer, stop } = await startEdgeBridge();
  try {
    const pending = fetch(`${endpoint.baseUrl}/v1.44/images/create?fromImage=nginx`, {
      method: 'POST',
      headers: { authorization: endpoint.authorization },
    });
    await answer(PROGRESS, 'error');
    const response = await pending;

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('Pulling from');
  } finally {
    await stop();
  }
});

test.each([
  ['error', false],
  ['complete', true],
])('a progress line followed by reason "%s" finishes the pull: %s', async (reason, finishes) => {
  const { endpoint, answer, stop } = await startEdgeBridge();
  const dockerApi = new Dockerode({
    host: endpoint.host,
    port: endpoint.port,
    protocol: 'http',
    headers: { Authorization: endpoint.authorization },
  });
  try {
    const outcome = dockerApi.pull('nginx:latest').then(readPullStream);
    const assertion = finishes
      ? expect(outcome).resolves.toBeUndefined()
      : expect(outcome).rejects.toMatchObject({ statusCode: 502 });
    await answer(PROGRESS, reason);
    await assertion;
  } finally {
    await stop();
  }
});
