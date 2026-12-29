import {
  getRetainedContainers,
  getWatchReportError,
  isScanIncomplete,
  isScanPartial,
  markScanIncomplete,
  markScanPartial,
  setRetainedContainers,
} from './watch-outcome.js';

describe('watch outcome', () => {
  test('marks one scan result incomplete without touching others', () => {
    const reports: unknown[] = [];

    expect(markScanIncomplete(reports)).toBe(reports);
    expect(isScanIncomplete(reports)).toBe(true);
    expect(isScanIncomplete([])).toBe(false);
  });

  test.each([undefined, null, 'x'])('treats %s as complete', (value) => {
    expect(isScanIncomplete(value)).toBe(false);
    expect(isScanPartial(value)).toBe(false);
    expect(getRetainedContainers(value)).toEqual([]);
  });

  test('keeps a subset scan apart from a failed one', () => {
    const reports: unknown[] = [];

    expect(markScanPartial(reports)).toBe(reports);
    expect(isScanPartial(reports)).toBe(true);
    expect(isScanIncomplete(reports)).toBe(false);
  });

  test('carries the containers a scan kept without checking', () => {
    const reports: unknown[] = [];
    const retained = [{ id: 'kept' }] as never;

    setRetainedContainers(reports, retained);

    expect(getRetainedContainers(reports)).toBe(retained);
    expect(getRetainedContainers([])).toEqual([]);
  });

  test('reads the lookup error a resolved report carries', () => {
    expect(getWatchReportError({ container: { error: { message: 'HTTP 429' } } })).toBe('HTTP 429');
  });

  test.each([undefined, null, {}, { container: {} }, { container: { error: undefined } }])(
    'treats %o as a successful check',
    (report) => {
      expect(getWatchReportError(report)).toBeUndefined();
    },
  );

  test('still reports an error without a message', () => {
    expect(getWatchReportError({ container: { error: {} } })).toBe('unknown error');
  });
});
