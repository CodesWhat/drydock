import type { WebSocketLike } from './EdgeAgentAdapter.js';

export type MockWs = WebSocketLike & {
  sent: string[];
  listeners: Map<string, ((...args: unknown[]) => void)[]>;
  emit: (event: string, ...args: unknown[]) => void;
};

/** WebSocket stand-in that records every frame and supports `off`. */
export function createMockWs(options: { withOff?: boolean } = {}): MockWs {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const sent: string[] = [];
  const ws: MockWs = {
    sent,
    listeners,
    send: vi.fn((data: string) => {
      sent.push(data);
    }),
    close: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };
  if (options.withOff !== false) {
    ws.off = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
      );
    });
  }
  return ws;
}

/** An AgentClient stand-in exposing only what the adapter touches. */
export function createMockClient(name = 'portwing-edge-test') {
  return {
    name,
    config: { host: 'http://edge-agent-placeholder', port: 0, secret: '' },
    isConnected: false,
    info: {} as Record<string, unknown>,
    handleEvent: vi.fn().mockResolvedValue(undefined),
    handleContainerSync: vi.fn().mockResolvedValue(undefined),
    handleComponentSync: vi.fn().mockResolvedValue(undefined),
    recoverControllerRollbacks: vi.fn().mockResolvedValue(undefined),
    scheduleStatsChangedPublic: vi.fn(),
  };
}

export type MockClient = ReturnType<typeof createMockClient>;

export function sentFrames(ws: MockWs): { type: string; data: Record<string, unknown> }[] {
  return ws.sent.map((raw) => JSON.parse(raw));
}

export function framesOfType(ws: MockWs, type: string) {
  return sentFrames(ws).filter((frame) => frame.type === type);
}

export function deliver(ws: MockWs, type: string, data: unknown) {
  ws.emit('message', JSON.stringify({ type, data }));
}

export async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}
