import { resolveSnoozeUntilFromInput } from '@/utils/snooze-date';

describe('resolveSnoozeUntilFromInput (mutation pins)', () => {
  it('returns the local end of day as an ISO string, computed with the same Date APIs', () => {
    expect(resolveSnoozeUntilFromInput('2026-03-15')).toBe(
      new Date('2026-03-15T23:59:59').toISOString(),
    );
    expect(resolveSnoozeUntilFromInput('2028-02-29')).toBe(
      new Date('2028-02-29T23:59:59').toISOString(),
    );
  });

  it('rejects a signed extended-year form even though Date can parse it', () => {
    // `new Date('+012026-01-01T23:59:59')` is a valid date in year 12026 and the split year
    // matches, so only the strict yyyy-mm-dd shape check keeps this out.
    expect(Number.isNaN(new Date('+012026-01-01T23:59:59').getTime())).toBe(false);
    expect(resolveSnoozeUntilFromInput('+012026-01-01')).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['short month and day', '2026-1-1'],
    ['two digit year', '26-01-01'],
    ['trailing text', '2026-01-01x'],
    ['leading text', 'x2026-01-01'],
    ['trailing newline', '2026-01-01\n'],
    ['full timestamp', '2026-01-01T00:00:00'],
  ])('rejects %s', (_label, input) => {
    expect(resolveSnoozeUntilFromInput(input)).toBeUndefined();
  });

  it.each([
    ['month 13', '2026-13-01'],
    ['month 00', '2026-00-10'],
    ['day 32', '2026-01-32'],
    ['day 00', '2026-01-00'],
    ['Feb 30 rolling into March', '2026-02-30'],
    ['Feb 29 in a non-leap year', '2026-02-29'],
    ['Apr 31 rolling into May', '2026-04-31'],
  ])('rejects the impossible calendar date: %s', (_label, input) => {
    expect(resolveSnoozeUntilFromInput(input)).toBeUndefined();
  });

  it('accepts the last day of every kind of month', () => {
    expect(resolveSnoozeUntilFromInput('2026-12-31')).toBe(
      new Date('2026-12-31T23:59:59').toISOString(),
    );
    expect(resolveSnoozeUntilFromInput('2026-04-30')).toBe(
      new Date('2026-04-30T23:59:59').toISOString(),
    );
  });

  it('rejects trailing text even when the lenient Date parser still reads the same day', () => {
    // 'Date' reads '2026-06-06 JunT23:59:59' as 6 June 2026, so only the format check rejects it.
    expect(resolveSnoozeUntilFromInput('2026-06-06 Jun')).toBeUndefined();
  });
});
