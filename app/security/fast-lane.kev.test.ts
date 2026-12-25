import type { Container } from '../model/container.js';
import {
  evaluateSecurityFastLane,
  SECURITY_FAST_LANE_ENV,
  SECURITY_FAST_LANE_ID_CAP,
  SECURITY_FAST_LANE_KEV_ENV,
  SECURITY_FAST_LANE_LABEL,
} from './fast-lane.js';
import { setKevCatalog } from './kev-catalog.js';
import { recordScannerProvenance, resetScannerProvenance } from './provenance.js';

const RUN = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const OTHER = `sha256:${'d'.repeat(64)}`;

const PROVENANCE = { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01' } as const;

type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
type Scan = NonNullable<Container['security']>['scan'];

const KEV_MEDIUM = 'CVE-2021-44228';
const KEV_OTHER = 'CVE-2022-0001';
const KEV_CRITICAL = 'CVE-2023-0001';

beforeEach(() => {
  resetScannerProvenance();
  recordScannerProvenance(PROVENANCE);
  setKevCatalog([KEV_MEDIUM, KEV_OTHER, KEV_CRITICAL]);
  process.env[SECURITY_FAST_LANE_KEV_ENV] = 'true';
});

afterEach(() => {
  setKevCatalog(undefined);
  delete process.env[SECURITY_FAST_LANE_KEV_ENV];
  delete process.env[SECURITY_FAST_LANE_ENV];
});

function ids(vulns: Array<[string, Severity]>, severity: Severity) {
  return [...new Set(vulns.filter(([, s]) => s === severity).map(([id]) => id))].sort();
}

function scan(vulns: Array<[string, Severity]>, overrides: Record<string, unknown> = {}): Scan {
  return {
    scanner: 'trivy',
    provenance: [PROVENANCE],
    image: `repo/app@${RUN}`,
    scannedRef: `repo/app@${RUN}`,
    imageDigest: RUN,
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'passed',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: vulns.length, high: 0, critical: 0 },
    vulnerabilities: vulns.map(([id, severity]) => ({ id, severity })),
    severityIds: { critical: ids(vulns, 'CRITICAL'), high: ids(vulns, 'HIGH') },
    ...overrides,
  } as never;
}

const candidateScan = (vulns: Array<[string, Severity]>, overrides = {}) =>
  scan(vulns, {
    image: `repo/app@${NEW}`,
    scannedRef: `repo/app@${NEW}`,
    imageDigest: NEW,
    scannedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  });

function makeContainer(
  running: Scan,
  candidate: Scan | undefined,
  overrides: Partial<Container> = {},
): Container {
  return {
    id: 'c1',
    name: 'web',
    labels: { [SECURITY_FAST_LANE_LABEL]: 'true' },
    image: { digest: { value: RUN } },
    result: { tag: '2.0.0', digest: NEW },
    security: { scan: running, ...(candidate ? { updateScan: candidate } : {}) },
    ...overrides,
  } as unknown as Container;
}

describe('security fast lane with the KEV policy', () => {
  test('a candidate that fixes a medium KEV finding qualifies', () => {
    const container = makeContainer(
      scan([
        [KEV_MEDIUM, 'MEDIUM'],
        ['CVE-2020-1', 'LOW'],
      ]),
      candidateScan([['CVE-2020-1', 'LOW']]),
    );

    expect(evaluateSecurityFastLane(container)).toStrictEqual({
      fixedIds: [KEV_MEDIUM],
      fixedCount: 1,
      fixedCritical: 0,
      fixedHigh: 0,
      fixedKev: 1,
    });
  });

  test('is off by default: the same update does not qualify without the option', () => {
    delete process.env[SECURITY_FAST_LANE_KEV_ENV];
    const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), candidateScan([]));

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test.each(['false', '', 'yes', '1'])('DD_SECURITY_FASTLANE_KEV=%j keeps it off', (value) => {
    process.env[SECURITY_FAST_LANE_KEV_ENV] = value;
    const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), candidateScan([]));

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('without a loaded catalog the policy finds nothing', () => {
    setKevCatalog(undefined);
    const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), candidateScan([]));

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('fixing a finding that is not in the catalog does not qualify', () => {
    const container = makeContainer(scan([['CVE-2020-1', 'MEDIUM']]), candidateScan([]));

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('a KEV finding the candidate still has does not qualify', () => {
    const container = makeContainer(
      scan([[KEV_MEDIUM, 'MEDIUM']]),
      candidateScan([[KEV_MEDIUM, 'MEDIUM']]),
    );

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('critical and KEV fixes add up, critical IDs first', () => {
    const container = makeContainer(
      scan([
        ['CVE-2024-9', 'CRITICAL'],
        [KEV_MEDIUM, 'MEDIUM'],
        ['GHSA-aaaa', 'HIGH'],
      ]),
      candidateScan([]),
    );

    expect(evaluateSecurityFastLane(container)).toStrictEqual({
      fixedIds: ['CVE-2024-9', 'GHSA-aaaa', KEV_MEDIUM],
      fixedCount: 3,
      fixedCritical: 1,
      fixedHigh: 1,
      fixedKev: 1,
    });
  });

  test('a critical KEV finding is counted once, as critical', () => {
    const container = makeContainer(scan([[KEV_CRITICAL, 'CRITICAL']]), candidateScan([]));

    expect(evaluateSecurityFastLane(container)).toStrictEqual({
      fixedIds: [KEV_CRITICAL],
      fixedCount: 1,
      fixedCritical: 1,
      fixedHigh: 0,
    });
  });

  test('keeps the ID cap on the list and the full count', () => {
    const many = Array.from({ length: SECURITY_FAST_LANE_ID_CAP + 3 }, (_unused, index) => {
      return `CVE-2022-${String(1000 + index)}`;
    });
    setKevCatalog(many);
    const container = makeContainer(
      scan(many.map((id): [string, Severity] => [id, 'LOW'])),
      candidateScan([]),
    );

    const result = evaluateSecurityFastLane(container);
    expect(result?.fixedIds).toHaveLength(SECURITY_FAST_LANE_ID_CAP);
    expect(result?.fixedCount).toBe(SECURITY_FAST_LANE_ID_CAP + 3);
    expect(result?.fixedKev).toBe(SECURITY_FAST_LANE_ID_CAP + 3);
  });

  test('a candidate list cut off at the storage limit proves no KEV fix', () => {
    const container = makeContainer(
      scan([[KEV_MEDIUM, 'MEDIUM']]),
      candidateScan([], { summary: { unknown: 0, low: 0, medium: 501, high: 0, critical: 0 } }),
    );

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('a KEV-only update that brings a different KEV finding does not qualify', () => {
    const container = makeContainer(
      scan([[KEV_MEDIUM, 'MEDIUM']]),
      candidateScan([[KEV_OTHER, 'LOW']]),
    );

    expect(evaluateSecurityFastLane(container)).toBeUndefined();
  });

  test('a critical fix still qualifies when the candidate brings a KEV finding', () => {
    const container = makeContainer(
      scan([['CVE-2024-9', 'CRITICAL']]),
      candidateScan([[KEV_OTHER, 'LOW']]),
    );

    expect(evaluateSecurityFastLane(container)?.fixedIds).toStrictEqual(['CVE-2024-9']);
  });

  describe('keeps the existing safety checks', () => {
    test('a candidate that introduces a new critical is still refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']]),
        candidateScan([['CVE-2024-9', 'CRITICAL']]),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('the container still has to opt in', () => {
      const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), candidateScan([]), {
        labels: { [SECURITY_FAST_LANE_LABEL]: 'false' },
      });

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('the policy does not opt a container in by itself', () => {
      const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), candidateScan([]), {
        labels: {},
      });

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a candidate scan with an error is refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']]),
        candidateScan([], { status: 'error', error: 'scanner failed' }),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a candidate scan of another digest is refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']]),
        candidateScan([], { imageDigest: OTHER, scannedRef: `repo/app@${OTHER}` }),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a candidate scan older than the running scan is refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']]),
        candidateScan([], { scannedAt: '2025-12-31T00:00:00.000Z' }),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a candidate scan without provenance is refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']]),
        candidateScan([], { provenance: undefined }),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a running scan that is not bound to the running digest is refused', () => {
      const container = makeContainer(
        scan([[KEV_MEDIUM, 'MEDIUM']], { imageDigest: OTHER }),
        candidateScan([]),
      );

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });

    test('a candidate with no stored scan is refused', () => {
      const container = makeContainer(scan([[KEV_MEDIUM, 'MEDIUM']]), undefined);

      expect(evaluateSecurityFastLane(container)).toBeUndefined();
    });
  });
});

describe('KEV fixes and the candidate finding list', () => {
  test.each([
    ['CRITICAL', 'critical'],
    ['HIGH', 'high'],
    ['LOW', 'low'],
  ] as const)(
    'a candidate list cut off below its %s count proves no KEV fix',
    (severity, summaryKey) => {
      const kept: Array<[string, Severity]> = [
        ['CVE-2020-1', severity],
        ['CVE-2020-2', severity],
      ];
      const running = scan([...kept, [KEV_MEDIUM, 'MEDIUM']]);
      const summary = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0, [summaryKey]: 2 };
      const complete = makeContainer(running, candidateScan(kept, { summary }));
      const truncated = makeContainer(
        running,
        candidateScan(kept, { summary, vulnerabilities: [{ id: 'CVE-2020-1', severity }] }),
      );

      expect(evaluateSecurityFastLane(complete)?.fixedIds).toStrictEqual([KEV_MEDIUM]);
      expect(evaluateSecurityFastLane(truncated)).toBeUndefined();
    },
  );

  test('a new finding that is not known exploited does not block a KEV-only fix', () => {
    const container = makeContainer(
      scan([[KEV_MEDIUM, 'MEDIUM']]),
      candidateScan([['CVE-2024-9999', 'LOW']]),
    );

    expect(evaluateSecurityFastLane(container)?.fixedIds).toStrictEqual([KEV_MEDIUM]);
  });

  test('lists the KEV fixes sorted, whatever order the scan reported them in', () => {
    const container = makeContainer(
      scan([
        [KEV_OTHER, 'LOW'],
        [KEV_MEDIUM, 'MEDIUM'],
      ]),
      candidateScan([]),
    );

    expect(evaluateSecurityFastLane(container)?.fixedIds).toStrictEqual([KEV_MEDIUM, KEV_OTHER]);
  });
});
