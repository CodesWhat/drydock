import { applyRelativeVerdict, isNoWorseThanCurrent } from './relative-gate.js';

const ZERO = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

function scan(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: 'repo/app:2',
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'blocked',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 1,
    summary: { ...ZERO, critical: 1 },
    vulnerabilities: [],
    ...overrides,
  } as never as Parameters<typeof applyRelativeVerdict>[0];
}

describe('isNoWorseThanCurrent', () => {
  test('passes when every blocking severity is equal or lower', () => {
    expect(
      isNoWorseThanCurrent({ ...ZERO, high: 1 }, { ...ZERO, critical: 1, high: 2 }, [
        'CRITICAL',
        'HIGH',
      ]),
    ).toBe(true);
  });

  test.each([
    ['critical', 'CRITICAL'],
    ['high', 'HIGH'],
    ['medium', 'MEDIUM'],
    ['low', 'LOW'],
    ['unknown', 'UNKNOWN'],
  ])('fails when %s rises and %s is a blocking severity', (key, severity) => {
    expect(isNoWorseThanCurrent({ ...ZERO, [key]: 1 }, ZERO, [severity as 'CRITICAL'])).toBe(false);
  });

  test.each(['medium', 'low', 'unknown'])(
    'ignores an extra %s finding when the block list is CRITICAL,HIGH',
    (key) => {
      expect(isNoWorseThanCurrent({ ...ZERO, [key]: 5 }, ZERO, ['CRITICAL', 'HIGH'])).toBe(true);
    },
  );

  test('an empty block list compares nothing', () => {
    expect(isNoWorseThanCurrent({ ...ZERO, critical: 9 }, ZERO, [])).toBe(true);
  });
});

describe('applyRelativeVerdict', () => {
  const current = scan({ image: 'repo/app:1', summary: { ...ZERO, critical: 1, high: 1 } });

  test.each(['passed', 'error'])('never rewrites a %s candidate scan', (status) => {
    const original = scan({ status });
    expect(applyRelativeVerdict(original, current)).toBe(original);
  });

  test('flips a no-worse blocked candidate to passed and reports the baseline', () => {
    expect(applyRelativeVerdict(scan(), current)).toMatchObject({
      status: 'passed',
      relativeGate: {
        decision: 'passed',
        reason: 'no-worse-than-current',
        currentSummary: current.summary,
      },
    });
  });

  test('keeps a worse candidate blocked and reports the baseline', () => {
    const worse = scan({ summary: { ...ZERO, critical: 2 } });
    expect(applyRelativeVerdict(worse, current)).toMatchObject({
      status: 'blocked',
      relativeGate: {
        decision: 'blocked',
        reason: 'candidate-worse',
        currentSummary: current.summary,
      },
    });
  });

  test('an added LOW finding does not fail a CRITICAL,HIGH gate', () => {
    const withLow = scan({ summary: { ...ZERO, critical: 1, low: 7, unknown: 2 } });
    expect(applyRelativeVerdict(withLow, current).status).toBe('passed');
  });

  test('an added LOW finding fails a gate that blocks on LOW', () => {
    const withLow = scan({
      blockSeverities: ['CRITICAL', 'HIGH', 'LOW'],
      summary: { ...ZERO, critical: 1, low: 1 },
    });
    expect(applyRelativeVerdict(withLow, current).status).toBe('blocked');
  });

  test.each([
    ['missing', undefined],
    ['errored', scan({ status: 'error' })],
  ])('a %s running scan is not a baseline', (_label, runningScan) => {
    const result = applyRelativeVerdict(scan(), runningScan);
    expect(result.status).toBe('blocked');
    expect(result.relativeGate).toStrictEqual({
      decision: 'blocked',
      reason: 'current-scan-unavailable',
    });
  });
});
