import { describe, expect, test } from 'vitest';
import { RingBuffer } from './ring-buffer.js';

describe('stats/ring-buffer mutants', () => {
  test('keeps exactly capacity entries and returns them oldest first after wrapping', () => {
    const buffer = new RingBuffer<number>(4);
    for (let value = 1; value <= 6; value += 1) {
      buffer.push(value);
    }
    expect(buffer.toArray()).toStrictEqual([3, 4, 5, 6]);
    expect(buffer.getLatest()).toBe(6);
  });

  test('a buffer filled to exactly its capacity is returned in insertion order', () => {
    const buffer = new RingBuffer<string>(3);
    buffer.push('a');
    buffer.push('b');
    buffer.push('c');
    expect(buffer.toArray()).toStrictEqual(['a', 'b', 'c']);
    expect(buffer.getLatest()).toBe('c');
  });

  test('a partially filled buffer returns only the pushed entries', () => {
    const buffer = new RingBuffer<number>(5);
    buffer.push(7);
    expect(buffer.toArray()).toStrictEqual([7]);
    expect(buffer.toArray()).toHaveLength(1);
  });

  test('an empty buffer has no latest entry and an empty array', () => {
    const buffer = new RingBuffer<number>(2);
    expect(buffer.getLatest()).toBeUndefined();
    expect(buffer.toArray()).toStrictEqual([]);
  });

  test('wraps the write index back to the start on every full cycle', () => {
    const buffer = new RingBuffer<number>(2);
    for (let value = 1; value <= 7; value += 1) {
      buffer.push(value);
      expect(buffer.getLatest()).toBe(value);
    }
    expect(buffer.toArray()).toStrictEqual([6, 7]);
  });

  test.each([
    ['zero', 0],
    ['negative', -4],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a fraction below one', 0.9],
  ])('normalizes %s capacity to one slot', (_label, capacity) => {
    const buffer = new RingBuffer<number>(capacity);
    buffer.push(1);
    buffer.push(2);
    expect(buffer.toArray()).toStrictEqual([2]);
  });

  test('truncates a fractional capacity', () => {
    const buffer = new RingBuffer<number>(2.9);
    buffer.push(1);
    buffer.push(2);
    buffer.push(3);
    expect(buffer.toArray()).toStrictEqual([2, 3]);
  });
});
