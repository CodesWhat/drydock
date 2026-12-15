import { describe, expect, test } from 'vitest';
import { formatLogDisplayTimestamp, toDisplayLogEntry } from './display-timestamp.js';

describe('display timestamp digits', () => {
  test('zero pads hours, minutes, seconds and milliseconds in local time', () => {
    const local = new Date(2026, 0, 2, 3, 4, 5, 6);
    expect(formatLogDisplayTimestamp(local.getTime())).toBe('[03:04:05.006]');
  });

  test('keeps two digit fields and three digit milliseconds as they are', () => {
    const local = new Date(2026, 0, 2, 13, 24, 35, 789);
    expect(formatLogDisplayTimestamp(local.getTime())).toBe('[13:24:35.789]');
    expect(formatLogDisplayTimestamp(local.toISOString())).toBe('[13:24:35.789]');
  });

  test('toDisplayLogEntry carries the formatted timestamp next to the entry fields', () => {
    const local = new Date(2026, 0, 2, 13, 24, 35, 9);
    const entry = { timestamp: local.getTime(), level: 'info', component: 'c', msg: 'm' };
    expect(toDisplayLogEntry(entry)).toStrictEqual({
      ...entry,
      displayTimestamp: '[13:24:35.009]',
    });
  });

  test.each([[Number.POSITIVE_INFINITY], [Number.NaN], [8.64e15 + 1]])(
    'a non-representable numeric timestamp %s shows a dash',
    (value) => {
      expect(formatLogDisplayTimestamp(value)).toBe('-');
    },
  );
});
