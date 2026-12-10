import { bootId, SseEventBuffer } from './sse-event-buffer.js';

const T0 = 1_000_000;

describe('SseEventBuffer default window', () => {
  test('retains an event through exactly five minutes and drops it after', () => {
    const buffer = new SseEventBuffer();
    buffer.push(`${bootId}:1`, 'dd:test', {}, T0);

    const atBoundary = buffer.replaySince(`${bootId}:0`, T0 + 5 * 60 * 1000);
    expect(atBoundary.kind).toBe('replay');
    expect(atBoundary.events.map((event) => event.id)).toEqual([`${bootId}:1`]);

    const pastBoundary = buffer.replaySince(`${bootId}:0`, T0 + 5 * 60 * 1000 + 1);
    expect(pastBoundary).toEqual({ kind: 'replay', events: [] });
  });
});

describe('SseEventBuffer eviction', () => {
  test('evicts every event once all of them are older than the window', () => {
    const buffer = new SseEventBuffer(1_000, 10);
    buffer.push(`${bootId}:1`, 'dd:a', {}, T0);
    buffer.push(`${bootId}:2`, 'dd:b', {}, T0 + 10);

    expect(() => buffer.evict(T0 + 1_000_000)).not.toThrow();
    expect(buffer.replaySince(`${bootId}:0`, T0 + 1_000_000)).toEqual({
      kind: 'replay',
      events: [],
    });
  });
});

describe('SseEventBuffer ring ids that are not well formed', () => {
  test('ignores a ring id without a colon when checking the oldest counter', () => {
    const buffer = new SseEventBuffer(60_000, 10);
    buffer.push('7', 'dd:a', {}, T0);

    const result = buffer.replaySince(`${bootId}:1`, T0);
    expect(result.kind).toBe('replay');
    expect(result.events.map((event) => event.id)).toEqual(['7']);
  });

  test('parses a ring id whose boot part is a single character', () => {
    const buffer = new SseEventBuffer(60_000, 10);
    buffer.push('a:7', 'dd:a', {}, T0);

    expect(buffer.replaySince(`${bootId}:1`, T0)).toEqual({ kind: 'resync-required', events: [] });
  });
});
