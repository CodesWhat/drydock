import {
  type ActiveSseClient,
  ActiveSseClientRegistry,
  type FlushableResponse,
} from './sse-active-client-registry.js';

function createClient(id: string, overrides: Partial<ActiveSseClient> = {}): ActiveSseClient {
  return {
    clientId: id,
    clientToken: `token-${id}`,
    clientTokenHash: Buffer.from(`hash-${id}`),
    clientTokenHashHex: `hex-${id}`,
    response: { write: vi.fn(), on: vi.fn() } as unknown as FlushableResponse,
    connectedAtMs: 1,
    ...overrides,
  };
}

describe('ActiveSseClientRegistry mutants', () => {
  test('simulateTokenHashOnlyDrift drops the token and response indexes but keeps the hash index', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);

    registry.simulateTokenHashOnlyDrift(client.response);

    expect(registry.sizeByToken()).toBe(0);
    expect(registry.sizeByResponse()).toBe(0);
    expect(registry.sizeByTokenHash()).toBe(1);
    expect(registry.getByTokenHashHex(client.clientTokenHashHex)).toBe(client);
  });

  test('simulateTokenHashOnlyDrift leaves a token index that points at another client', () => {
    const registry = new ActiveSseClientRegistry();
    const first = createClient('a');
    const second = createClient('b', { clientToken: first.clientToken });
    registry.add(first);
    registry.add(second);

    registry.simulateTokenHashOnlyDrift(first.response);

    expect(registry.sizeByToken()).toBe(1);
    expect(registry.listClientTokens().has(first.clientToken)).toBe(true);
    expect(registry.hasByResponse(first.response)).toBe(false);
  });

  test('simulateTokenHashOnlyDrift ignores a response that is not registered', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);

    registry.simulateTokenHashOnlyDrift({} as FlushableResponse);

    expect(registry.sizeByToken()).toBe(1);
    expect(registry.sizeByTokenHash()).toBe(1);
    expect(registry.sizeByResponse()).toBe(1);
  });

  test('hasConsistentReferences is true only when all three indexes hold the client', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    expect(registry.hasConsistentReferences(client)).toBe(false);
    registry.add(client);
    expect(registry.hasConsistentReferences(client)).toBe(true);
  });

  test('hasConsistentReferences is false when only the response index matches', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);
    registry.add(
      createClient('b', {
        clientToken: client.clientToken,
        clientTokenHashHex: client.clientTokenHashHex,
      }),
    );
    expect(registry.hasConsistentReferences(client)).toBe(false);
  });

  test('hasConsistentReferences is false when only the token index matches', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);
    registry.add(
      createClient('b', {
        response: client.response,
        clientTokenHashHex: client.clientTokenHashHex,
      }),
    );
    expect(registry.hasConsistentReferences(client)).toBe(false);
  });

  test('hasConsistentReferences is false when only the hash index matches', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);
    registry.add(createClient('b', { response: client.response, clientToken: client.clientToken }));
    expect(registry.hasConsistentReferences(client)).toBe(false);
  });

  test('hasConsistentReferences is false when two indexes match and the third does not', () => {
    const registry = new ActiveSseClientRegistry();
    const client = createClient('a');
    registry.add(client);
    registry.add(createClient('b', { clientTokenHashHex: client.clientTokenHashHex }));
    expect(registry.hasConsistentReferences(client)).toBe(false);

    const other = createClient('c');
    registry.add(other);
    registry.add(createClient('d', { response: other.response }));
    expect(registry.hasConsistentReferences(other)).toBe(false);

    const third = createClient('e');
    registry.add(third);
    registry.add(createClient('f', { clientToken: third.clientToken }));
    expect(registry.hasConsistentReferences(third)).toBe(false);
  });
});
