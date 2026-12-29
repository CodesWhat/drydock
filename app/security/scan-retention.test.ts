import type { ContainerSecurityScan } from './scan.js';
import { retainLastGoodScan } from './scan-retention.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'c'.repeat(64)}`;

function scan(overrides: Partial<ContainerSecurityScan> = {}): ContainerSecurityScan {
  return {
    scanner: 'trivy',
    image: 'repo/app:1',
    imageDigest: DIGEST,
    scannedAt: new Date().toISOString(),
    status: 'blocked',
    blockSeverities: ['CRITICAL'],
    blockingCount: 1,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
    vulnerabilities: [],
    ...overrides,
  };
}

function failure(overrides: Partial<ContainerSecurityScan> = {}): ContainerSecurityScan {
  return scan({
    scannedAt: '2026-04-01T12:00:00.000Z',
    status: 'error',
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    error: 'database download failed',
    ...overrides,
  });
}

describe('retainLastGoodScan', () => {
  test.each(['passed', 'blocked'] as const)(
    'keeps a recent %s scan of the same digest and records the failure on it',
    (status) => {
      const previous = scan({ status });

      expect(retainLastGoodScan(previous, failure())).toStrictEqual({
        ...previous,
        lastFailure: {
          failedAt: '2026-04-01T12:00:00.000Z',
          error: 'database download failed',
        },
      });
    },
  );

  test('fills in the failure time and reason when the failed scan has neither', () => {
    const before = Date.now();

    const stored = retainLastGoodScan(scan(), failure({ scannedAt: '', error: undefined }));

    expect(stored.lastFailure?.error).toBe('Unknown security scan error');
    expect(Date.parse(stored.lastFailure?.failedAt as string)).toBeGreaterThanOrEqual(before);
  });

  const partial = (overrides: Partial<ContainerSecurityScan> = {}) =>
    failure({
      scannedAt: new Date().toISOString(),
      summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
      error: 'Grype: database download failed',
      ...overrides,
    });

  test('keeps the findings of a partly failed scan when the next scan finds nothing', () => {
    const previous = partial();

    expect(retainLastGoodScan(previous, failure())).toStrictEqual({
      ...previous,
      lastFailure: { failedAt: '2026-04-01T12:00:00.000Z', error: 'database download failed' },
    });
  });

  test('replaces a partly failed scan when the new failure has findings of its own', () => {
    const result = partial({ error: 'Trivy: timeout' });

    expect(retainLastGoodScan(partial(), result)).toBe(result);
  });

  const failedAt = '2026-04-02T12:00:00.000Z';
  const lastFailure = { failedAt, error: 'disk full' };

  test('keeps a later failure on a result that is older than it, such as a cache hit', () => {
    const cached = scan({ status: 'passed', scannedAt: '2026-04-01T12:00:00.000Z' });

    expect(retainLastGoodScan(scan({ lastFailure }), cached)).toStrictEqual({
      ...cached,
      lastFailure,
    });
  });

  test.each([
    ['is newer than the failure', { scannedAt: '2026-04-03T12:00:00.000Z' }],
    [
      'is of another image digest',
      { scannedAt: '2026-04-01T12:00:00.000Z', imageDigest: OTHER_DIGEST },
    ],
  ])('drops the earlier failure when the result %s', (_label, overrides) => {
    const result = scan({ status: 'passed', ...overrides });

    expect(retainLastGoodScan(scan({ lastFailure }), result)).toBe(result);
  });

  test.each([
    ['passed', scan({ status: 'passed' })],
    ['blocked', scan({ status: 'blocked' })],
  ])('replaces the stored scan with a new %s result', (_status, result) => {
    expect(retainLastGoodScan(scan(), result)).toBe(result);
  });

  test.each([
    ['there is no stored scan', undefined],
    ['the stored scan failed too', failure()],
    ['the stored scan is of another image digest', scan({ imageDigest: OTHER_DIGEST })],
    ['the stored scan has no image digest', scan({ imageDigest: undefined })],
    [
      'the stored scan is older than seven days',
      scan({ scannedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }),
    ],
    ['the stored scan has no readable time', scan({ scannedAt: 'never' })],
  ])('stores the failure when %s', (_label, previous) => {
    const result = failure();

    expect(retainLastGoodScan(previous, result)).toBe(result);
  });
});
