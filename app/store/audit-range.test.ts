import { describe, expect, test } from 'vitest';
import { resolveAuditDateRange } from './audit-range.js';

describe('resolveAuditDateRange', () => {
  test('returns no bounds when neither is given', () => {
    expect(resolveAuditDateRange()).toEqual({});
    expect(resolveAuditDateRange('', '')).toEqual({});
  });

  test('takes a full timestamp exactly as written', () => {
    expect(resolveAuditDateRange('2026-11-01T10:00:00.000Z', '2026-11-02T11:30:00.000Z')).toEqual({
      fromMs: Date.parse('2026-11-01T10:00:00.000Z'),
      toMs: Date.parse('2026-11-02T11:30:00.000Z'),
    });
  });

  test('a bare from date starts at the beginning of that UTC day', () => {
    expect(resolveAuditDateRange('2026-11-29')).toEqual({
      fromMs: Date.parse('2026-11-29T00:00:00Z'),
    });
  });

  test('a bare to date runs to the last millisecond of that UTC day', () => {
    expect(resolveAuditDateRange(undefined, '2026-11-29')).toEqual({
      toMs: Date.parse('2026-11-29T23:59:59.999Z'),
    });
  });

  test('the same bare date as from and to covers exactly that day', () => {
    const range = resolveAuditDateRange('2026-11-29', '2026-11-29');
    expect(range).toEqual({
      fromMs: Date.parse('2026-11-29T00:00:00Z'),
      toMs: Date.parse('2026-11-29T23:59:59.999Z'),
    });
  });

  test('names the bound that does not parse', () => {
    expect(resolveAuditDateRange('nope')).toEqual({ error: 'from' });
    expect(resolveAuditDateRange('2026-11-01', 'also-nope')).toEqual({ error: 'to' });
  });

  test('rejects a from after the to as a range error', () => {
    expect(resolveAuditDateRange('2026-12-01', '2026-11-01')).toEqual({ error: 'range' });
  });
});
