import { describe, expect, test } from 'vitest';
import { resolveAuditDateRange } from './audit-range.js';

const DAY_MS = 86_400_000;

describe('resolveAuditDateRange bare dates', () => {
  test('a bare to date adds exactly one day minus a millisecond', () => {
    const midnight = Date.parse('2026-11-29T00:00:00Z');
    expect(resolveAuditDateRange(undefined, '2026-11-29').toMs).toBe(midnight + DAY_MS - 1);
  });

  test('a bare from date is taken at midnight, not extended', () => {
    expect(resolveAuditDateRange('2026-11-29').fromMs).toBe(Date.parse('2026-11-29T00:00:00Z'));
  });

  test.each([
    '2026-11-29T00:00:00Z',
    '2026-11-29T10:00:00.000Z',
    '2026-11-29T00:00',
    '2026-11-29 ',
    ' 2026-11-29',
    'x 2026-11-29',
    '2026-1-29',
    '2026-11-9',
    '2026-11',
  ])('a to value of %j is taken exactly as parsed', (value) => {
    const parsed = Date.parse(value);
    expect(Number.isNaN(parsed)).toBe(false);
    expect(resolveAuditDateRange(undefined, value)).toStrictEqual({ toMs: parsed });
  });

  test('an unpadded or partial date is not mistaken for a bare date', () => {
    expect(resolveAuditDateRange(undefined, '12345-11-29').error).toBeUndefined();
    expect(resolveAuditDateRange(undefined, '2026-11-29T00:00:00.000+02:00')).toStrictEqual({
      toMs: Date.parse('2026-11-29T00:00:00.000+02:00'),
    });
  });
});

describe('resolveAuditDateRange validation', () => {
  test('names the unusable bound and drops the others', () => {
    expect(resolveAuditDateRange('nope', '2026-11-29')).toStrictEqual({ error: 'from' });
    expect(resolveAuditDateRange('2026-11-01', 'nope')).toStrictEqual({ error: 'to' });
    expect(resolveAuditDateRange(undefined, 'nope')).toStrictEqual({ error: 'to' });
    expect(resolveAuditDateRange(undefined, '2026-13-45')).toStrictEqual({ error: 'to' });
  });

  test('a from after the to is a range error', () => {
    expect(resolveAuditDateRange('2026-11-30', '2026-11-29T00:00:00Z')).toStrictEqual({
      error: 'range',
    });
    expect(
      resolveAuditDateRange('2026-11-29T00:00:00.001Z', '2026-11-29T00:00:00.000Z'),
    ).toStrictEqual({ error: 'range' });
  });

  test('equal bounds are a usable range', () => {
    expect(
      resolveAuditDateRange('2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z'),
    ).toStrictEqual({
      fromMs: Date.parse('2026-11-29T00:00:00.000Z'),
      toMs: Date.parse('2026-11-29T00:00:00.000Z'),
    });
  });

  test('a lone bound is never a range error, however large', () => {
    expect(resolveAuditDateRange('2999-01-01')).toStrictEqual({ fromMs: Date.parse('2999-01-01') });
    expect(resolveAuditDateRange(undefined, '1970-01-01T00:00:00Z')).toStrictEqual({ toMs: 0 });
  });

  test('absent bounds are absent keys, not undefined values', () => {
    const none = resolveAuditDateRange();
    expect(Object.keys(none)).toEqual([]);
    expect(Object.keys(resolveAuditDateRange('2026-11-01'))).toEqual(['fromMs']);
    expect(Object.keys(resolveAuditDateRange(undefined, '2026-11-01'))).toEqual(['toMs']);
    expect(Object.keys(resolveAuditDateRange('2026-11-01', '2026-11-02'))).toEqual([
      'fromMs',
      'toMs',
    ]);
  });
});
