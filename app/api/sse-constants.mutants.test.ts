import { SSE_STALE_SWEEP_INTERVAL_MS } from './sse-constants.js';

describe('sse constants', () => {
  test('the stale client sweep runs every five minutes', () => {
    expect(SSE_STALE_SWEEP_INTERVAL_MS).toBe(300_000);
  });
});
