import type { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter, type StateFrameBudget } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  type MockClient,
  type MockWs,
  sentFrames,
  settle,
} from './EdgeAgentAdapter.mutants.test.helpers.js';

const { log } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../log/index.js', () => ({ default: { child: vi.fn(() => log) } }));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./index.js', () => ({
  addAgent: vi.fn(),
  removeAgent: vi.fn(),
  getAgent: vi.fn(),
  getAgents: vi.fn(() => []),
}));

const OVERFLOW = { code: 'state-queue-overflow', message: 'Too many unprocessed state frames' };

interface Peer {
  adapter: EdgeAgentAdapter;
  ws: MockWs;
  client: MockClient;
  release: () => void;
}

const created: EdgeAgentAdapter[] = [];

/** An activated adapter whose ordered-frame handler never finishes until `release()`. */
function peer(name: string, budget: Partial<StateFrameBudget> = {}): Peer {
  const ws = createMockWs();
  const client = createMockClient(name);
  const gates: (() => void)[] = [];
  client.handleEvent.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        gates.push(resolve);
      }),
  );
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws, {
    stateFrameBudget: budget,
  });
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client, release: () => gates.shift()?.() };
}

const BASE = JSON.stringify({ type: 'dd:container_added', data: { container: { id: '' } } });

/** An ordered frame whose raw size is exactly `bytes`. */
function frameOfSize(bytes: number): string {
  const raw = JSON.stringify({
    type: 'dd:container_added',
    data: { container: { id: 'x'.repeat(bytes - BASE.length) } },
  });
  expect(Buffer.byteLength(raw)).toBe(bytes);
  return raw;
}

function frameWithId(id: string): string {
  return JSON.stringify({ type: 'dd:container_added', data: { container: { id } } });
}

function send(target: Peer, raw: string) {
  target.ws.emit('message', raw);
}

function wasCut(target: Peer) {
  return (target.ws.close as ReturnType<typeof vi.fn>).mock.calls.some(
    ([code, reason]) => code === 1008 && reason === OVERFLOW.code,
  );
}

beforeEach(() => {
  log.warn.mockClear();
  log.error.mockClear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
});

describe('per-connection budget boundaries', () => {
  test('exactly maxFrames pending frames are admitted and the next one is refused', async () => {
    const target = peer('edge-frames', { maxFrames: 3 });
    for (const id of ['a', 'b', 'c']) {
      send(target, frameWithId(id));
    }
    expect(wasCut(target)).toBe(false);
    expect(target.adapter['pendingStateFrames'].size).toBe(3);

    send(target, frameWithId('d'));
    expect(wasCut(target)).toBe(true);
  });

  test('admitted frames are handled in arrival order once the handler frees up', async () => {
    const target = peer('edge-order', { maxFrames: 3 });
    for (const id of ['a', 'b', 'c']) {
      send(target, frameWithId(id));
    }
    for (let i = 0; i < 3; i += 1) {
      await settle();
      target.release();
    }
    await vi.waitFor(() => expect(target.client.handleEvent).toHaveBeenCalledTimes(3));
    expect(target.client.handleEvent.mock.calls.map(([, container]) => container.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    await vi.waitFor(() => expect(target.adapter['pendingStateFrames'].size).toBe(0));
  });

  test('a frame exactly as large as maxBytes is admitted, one byte over is not', () => {
    const size = BASE.length + 20;
    const fits = peer('edge-bytes-fit', { maxBytes: size });
    send(fits, frameOfSize(size));
    expect(wasCut(fits)).toBe(false);
    expect(fits.adapter['pendingStateBytes']).toBe(size);

    const tooBig = peer('edge-bytes-over', { maxBytes: size - 1 });
    send(tooBig, frameOfSize(size));
    expect(wasCut(tooBig)).toBe(true);
  });

  test('pending bytes accumulate across frames up to maxBytes', () => {
    const size = BASE.length + 20;
    const target = peer('edge-bytes-sum', { maxBytes: size * 2 });
    send(target, frameOfSize(size));
    send(target, frameOfSize(size));
    expect(wasCut(target)).toBe(false);
    expect(target.adapter['pendingStateBytes']).toBe(size * 2);
    send(target, frameOfSize(size));
    expect(wasCut(target)).toBe(true);
  });

  test('handled frames give their bytes back so the same budget can be reused', async () => {
    const size = BASE.length + 20;
    const target = peer('edge-bytes-reuse', { maxBytes: size });
    for (let round = 0; round < 3; round += 1) {
      send(target, frameOfSize(size));
      expect(wasCut(target)).toBe(false);
      await settle();
      target.release();
      await vi.waitFor(() => expect(target.adapter['pendingStateBytes']).toBe(0));
    }
    expect(target.client.handleEvent).toHaveBeenCalledTimes(3);
  });

  test('a refused frame closes the connection with an error frame and a diagnostic', () => {
    const target = peer('edge-refused', { maxFrames: 2 });
    send(target, frameOfSize(BASE.length + 4));
    send(target, frameOfSize(BASE.length + 4));
    const accepted = target.adapter['pendingStateBytes'];
    send(target, frameOfSize(BASE.length + 4));

    expect(target.ws.close).toHaveBeenCalledWith(1008, OVERFLOW.code);
    expect(sentFrames(target.ws).at(-1)).toEqual({ type: 'error', data: OVERFLOW });
    expect(log.warn).toHaveBeenCalledWith(
      `Edge agent edge-refused exceeded the pending state frame budget (2 frames, ${accepted} bytes); closing connection`,
    );
  });
});

describe('shared budget', () => {
  const GLOBAL = 5000;

  /** Admit one frame of `bytes` on a fresh peer so it holds exactly that many pending bytes. */
  function holder(name: string, bytes: number, maxGlobalBytes = GLOBAL) {
    const target = peer(name, { maxGlobalBytes });
    send(target, frameOfSize(bytes));
    expect(wasCut(target)).toBe(false);
    return target;
  }

  test('a frame exactly filling the shared budget is admitted', () => {
    const target = peer('edge-global-fit', { maxGlobalBytes: BASE.length + 10 });
    send(target, frameOfSize(BASE.length + 10));
    expect(wasCut(target)).toBe(false);
    const over = peer('edge-global-over', { maxGlobalBytes: BASE.length + 10 });
    send(over, frameOfSize(BASE.length + 10));
    expect(wasCut(over)).toBe(true);
  });

  test('a lone connection that overflows the shared budget is cut off itself', () => {
    const target = peer('edge-global-alone', { maxGlobalBytes: 50 });
    send(target, frameOfSize(BASE.length + 10));
    expect(wasCut(target)).toBe(true);
  });

  test.each([
    ['the heaviest peer is first in line', 3000, 1000],
    ['the heaviest peer is in the middle', 1000, 3000],
  ])('when %s it is the one that gets cut', (_label, firstBytes, secondBytes) => {
    const first = holder('edge-first', firstBytes);
    const second = holder('edge-second', secondBytes);
    const incoming = holder('edge-incoming', 500);

    send(incoming, frameOfSize(1000));

    const heaviest = firstBytes > secondBytes ? first : second;
    const lighter = heaviest === first ? second : first;
    expect(wasCut(heaviest)).toBe(true);
    expect(sentFrames(heaviest.ws).at(-1)).toEqual({ type: 'error', data: OVERFLOW });
    expect(wasCut(lighter)).toBe(false);
    expect(wasCut(incoming)).toBe(false);
    expect(incoming.adapter['pendingStateFrames'].size).toBe(2);
    expect(log.warn).toHaveBeenCalledWith(
      `Edge agent ${heaviest.client.name} holds the most pending state bytes (${Math.max(firstBytes, secondBytes)}) while the shared budget is full; closing connection`,
    );
  });

  test('equally heavy peers: the one that arrived first is cut, not the later one', () => {
    const first = holder('edge-tie-first', 2000);
    const second = holder('edge-tie-second', 2000);
    const incoming = holder('edge-tie-incoming', 500);

    send(incoming, frameOfSize(1000));

    expect(wasCut(first)).toBe(true);
    expect(wasCut(second)).toBe(false);
    expect(wasCut(incoming)).toBe(false);
  });

  test('a peer that is no heavier than the incoming connection would be is left alone', () => {
    const other = holder('edge-peer', 2000, 3500);
    const incoming = holder('edge-incoming-equal', 1000, 3500);

    // 2000 held by the peer vs 1000 + 1000 for the incoming connection: not strictly heavier.
    send(incoming, frameOfSize(1000));

    expect(wasCut(incoming)).toBe(true);
    expect(wasCut(other)).toBe(false);
  });

  test('cutting the heaviest peer keeps going until the new frame fits', () => {
    const incoming = peer('edge-incoming-multi', { maxGlobalBytes: 3000 });
    send(incoming, frameOfSize(500));
    const big = holder('edge-big', 3000, 100_000);
    const mid = holder('edge-mid', 2000, 100_000);

    send(incoming, frameOfSize(1000));

    expect(wasCut(big)).toBe(true);
    expect(wasCut(mid)).toBe(true);
    expect(wasCut(incoming)).toBe(false);
    expect(incoming.adapter['pendingStateFrames'].size).toBe(2);
  });

  test('a peer that has already handled part of its backlog still counts as a holder', async () => {
    const incoming = peer('edge-incoming-late', { maxGlobalBytes: 3000 });
    send(incoming, frameOfSize(500));
    const heavy = peer('edge-draining', { maxGlobalBytes: 100_000 });
    send(heavy, frameOfSize(2000));
    send(heavy, frameOfSize(2000));
    await settle();
    heavy.release();
    await vi.waitFor(() => expect(heavy.client.handleEvent).toHaveBeenCalledTimes(2));
    expect(heavy.adapter['pendingStateFrames'].size).toBe(1);

    send(incoming, frameOfSize(1000));

    expect(wasCut(heavy)).toBe(true);
    expect(wasCut(incoming)).toBe(false);
  });
});
