import { ddEnvVars } from '../configuration/index.js';
import type { Container } from './container.js';
import { computeUpdateEligibility, type UpdateEligibilityContext } from './update-eligibility.js';

const FIXED_NOW = new Date('2026-04-23T12:00:00.000Z').getTime();
const BLOCKING = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
const CLEAN = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 };
const CANDIDATE_DIGEST = `sha256:${'b'.repeat(64)}`;
const STANDARD_HINT = 'Lower the scan severity threshold before updating.';
const NOT_SCANNED_HINT =
  'Scan the update candidate by running a security scan on this container. The relative gate clears the hold when the candidate is no worse than the running image.';

function scan(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: 'nginx:1.0.0',
    scannedAt: new Date(FIXED_NOW).toISOString(),
    status: 'blocked',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 2,
    summary: BLOCKING,
    vulnerabilities: [],
    ...overrides,
  };
}

/** A scan of the pending candidate, bound to its digest. */
function candidateScan(overrides: Record<string, unknown> = {}) {
  return scan({
    image: `nginx@${CANDIDATE_DIGEST}`,
    imageDigest: CANDIDATE_DIGEST,
    status: 'passed',
    summary: CLEAN,
    blockingCount: 0,
    ...overrides,
  });
}

function makeContainer(
  security: Record<string, unknown>,
  result: Record<string, unknown> = { tag: '1.1.0', digest: CANDIDATE_DIGEST },
): Container {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    image: {
      id: 'img-1',
      registry: { name: 'hub', url: 'https://registry-1.docker.io' },
      name: 'nginx',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result,
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    security,
  } as unknown as Container;
}

function context(): UpdateEligibilityContext {
  return {
    triggers: {
      'docker.update': {
        type: 'docker',
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
      } as never,
    },
    getActiveOperation: () => undefined,
    now: FIXED_NOW,
  };
}

function securityBlocker(container: Container) {
  return computeUpdateEligibility(container, context()).blockers.find(
    (blocker) => blocker.reason === 'security-scan-blocked',
  );
}

const noWorseCandidate = candidateScan({
  summary: BLOCKING,
  relativeGate: { decision: 'passed', reason: 'no-worse-than-current', currentSummary: BLOCKING },
});

afterEach(() => {
  delete ddEnvVars.DD_SECURITY_GATE_RELATIVE;
  delete ddEnvVars.DD_SECURITY_BLOCK_SEVERITY;
});

describe('security-scan-blocked with the relative gate', () => {
  describe('on', () => {
    beforeEach(() => {
      ddEnvVars.DD_SECURITY_GATE_RELATIVE = 'true';
    });

    test('a blocked running scan does not block a candidate that is no worse', () => {
      const container = makeContainer({ scan: scan(), updateScan: noWorseCandidate });
      expect(securityBlocker(container)).toBeUndefined();
    });

    test('a candidate that passed outright does not need a relative verdict', () => {
      const container = makeContainer({ scan: scan(), updateScan: candidateScan() });
      expect(securityBlocker(container)).toBeUndefined();
    });

    test('a worse candidate stays blocked with the standard hint', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: candidateScan({
          status: 'blocked',
          relativeGate: { decision: 'blocked', reason: 'candidate-worse' },
        }),
      });
      expect(securityBlocker(container)?.actionHint).toBe(STANDARD_HINT);
    });

    test('no candidate scan keeps the hard blocker and says to scan the candidate', () => {
      const blocker = securityBlocker(makeContainer({ scan: scan() }));
      expect(blocker).toMatchObject({
        reason: 'security-scan-blocked',
        severity: 'hard',
        actionable: true,
        actionHint: NOT_SCANNED_HINT,
      });
      expect(blocker?.message).toContain('it has not been scanned');
    });

    test('a scan of an older candidate counts as no candidate scan', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: {
          ...noWorseCandidate,
          image: `nginx@sha256:${'c'.repeat(64)}`,
          imageDigest: `sha256:${'c'.repeat(64)}`,
        },
      });
      expect(securityBlocker(container)?.actionHint).toBe(NOT_SCANNED_HINT);
    });

    test('an errored candidate scan of this candidate keeps the standard blocker', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: candidateScan({ status: 'error' }),
      });
      expect(securityBlocker(container)?.actionHint).toBe(STANDARD_HINT);
    });

    test('a stored relative pass of a partly failed candidate scan stays blocked', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: { ...noWorseCandidate, error: 'Grype: database download failed' },
      });
      expect(securityBlocker(container)?.actionHint).toBe(STANDARD_HINT);
    });

    test.each([
      ['passed', scan({ status: 'passed' })],
      ['missing', undefined],
    ])(
      'a stored partial relative pass stays blocked when the running scan is %s',
      (_label, running) => {
        const container = makeContainer({
          scan: running,
          updateScan: { ...noWorseCandidate, error: 'Grype: database download failed' },
        });
        expect(securityBlocker(container)?.actionHint).toBe(STANDARD_HINT);
      },
    );

    test('a partial relative pass of an older candidate does not block this one', () => {
      const container = makeContainer({
        scan: scan({ status: 'passed' }),
        updateScan: {
          ...noWorseCandidate,
          imageDigest: `sha256:${'c'.repeat(64)}`,
          image: `nginx@sha256:${'c'.repeat(64)}`,
          error: 'Grype: database download failed',
        },
      });
      expect(securityBlocker(container)).toBeUndefined();
    });

    test('a running scan that is not blocked never blocks', () => {
      const container = makeContainer({ scan: scan({ status: 'passed' }) });
      expect(securityBlocker(container)).toBeUndefined();
    });

    describe('candidate identity', () => {
      const tagOnlyScan = (overrides: Record<string, unknown> = {}) =>
        candidateScan({ image: 'nginx:1.1.0', imageDigest: undefined, ...overrides });

      test('a tag-only match does not clear an outright pass', () => {
        const container = makeContainer(
          { scan: scan(), updateScan: tagOnlyScan() },
          { tag: '1.1.0' },
        );
        expect(securityBlocker(container)?.actionHint).toBe(NOT_SCANNED_HINT);
      });

      test('a tag-only match does not clear a relative pass', () => {
        const container = makeContainer(
          {
            scan: scan(),
            updateScan: tagOnlyScan({
              relativeGate: { decision: 'passed', reason: 'no-worse-than-current' },
            }),
          },
          { tag: '1.1.0' },
        );
        expect(securityBlocker(container)?.actionHint).toBe(NOT_SCANNED_HINT);
      });

      test('a scan of a tag the candidate digest has since replaced does not clear', () => {
        const container = makeContainer(
          { scan: scan(), updateScan: tagOnlyScan() },
          { tag: '1.1.0', digest: CANDIDATE_DIGEST },
        );
        expect(securityBlocker(container)?.actionHint).toBe(NOT_SCANNED_HINT);
      });
    });

    describe('scan-time block severities', () => {
      test('an outright pass scanned under fewer severities than configured stays blocked', () => {
        const container = makeContainer({
          scan: scan(),
          updateScan: candidateScan({ blockSeverities: ['CRITICAL'] }),
        });
        const blocker = securityBlocker(container);
        expect(blocker?.severity).toBe('hard');
        expect(blocker?.actionHint).toBe(NOT_SCANNED_HINT);
      });

      test('an outright pass scanned under more severities than configured clears', () => {
        const container = makeContainer({
          scan: scan(),
          updateScan: candidateScan({ blockSeverities: ['CRITICAL', 'HIGH', 'MEDIUM'] }),
        });
        expect(securityBlocker(container)).toBeUndefined();
      });

      test('the comparison follows the configured list and ignores case', () => {
        ddEnvVars.DD_SECURITY_BLOCK_SEVERITY = 'CRITICAL';
        const container = makeContainer({
          scan: scan(),
          updateScan: candidateScan({ blockSeverities: ['critical'] }),
        });
        expect(securityBlocker(container)).toBeUndefined();
      });

      test('a configured list of NONE needs no particular scan severities', () => {
        ddEnvVars.DD_SECURITY_BLOCK_SEVERITY = 'NONE';
        const container = makeContainer({
          scan: scan(),
          updateScan: candidateScan({ blockSeverities: [] }),
        });
        expect(securityBlocker(container)).toBeUndefined();
      });
    });
  });

  describe('off', () => {
    test('a blocked running scan with no candidate scan keeps the original blocker', () => {
      expect(securityBlocker(makeContainer({ scan: scan() }))).toMatchObject({
        message: 'Security scan is blocking this update (critical/high vulnerabilities).',
        actionHint: STANDARD_HINT,
      });
    });

    test('a candidate that passed outright does not clear a blocked running scan', () => {
      const container = makeContainer({ scan: scan(), updateScan: candidateScan() });
      expect(securityBlocker(container)?.actionHint).toBe(STANDARD_HINT);
    });

    test('a stored relative pass bound to the candidate digest still clears the running scan', () => {
      const container = makeContainer({ scan: scan(), updateScan: noWorseCandidate });
      expect(securityBlocker(container)).toBeUndefined();
    });
  });
});

describe('computeUpdateEligibility, rolled back candidate', () => {
  const INDEX_DIGEST = `sha256:${'e'.repeat(64)}`;

  function rolledBack(targetDigest: string, result: Record<string, unknown>) {
    const container = makeContainer({}, result);
    container.updateRollback = {
      recordedAt: new Date(FIXED_NOW).toISOString(),
      targetDigest,
      reason: 'manual-rollback',
      lastError: '',
    };
    return computeUpdateEligibility(container, context()).blockers.some(
      (blocker) => blocker.reason === 'last-update-rolled-back',
    );
  }

  test.each([
    ['the candidate digest', CANDIDATE_DIGEST, { tag: '1.1.0', digest: CANDIDATE_DIGEST }],
    [
      'the manifest list digest',
      INDEX_DIGEST,
      {
        tag: '1.1.0',
        digest: CANDIDATE_DIGEST,
        indexDigest: INDEX_DIGEST,
      },
    ],
    ['the tag of a tag update with a digest', '1.1.0', { tag: '1.1.0', digest: CANDIDATE_DIGEST }],
    ['the tag of a tag update', '1.1.0', { tag: '1.1.0' }],
  ])('blocks a record of %s', (_label, record, result) => {
    expect(rolledBack(record, result)).toBe(true);
  });

  test.each([
    ['another digest', INDEX_DIGEST, { tag: '1.1.0', digest: CANDIDATE_DIGEST }],
    ['another tag', '1.0.5', { tag: '1.1.0', digest: CANDIDATE_DIGEST }],
    ['the running tag of a digest update', '1.0.0', { tag: '1.0.0', digest: CANDIDATE_DIGEST }],
  ])('does not block a record of %s', (_label, record, result) => {
    const container = makeContainer({}, result);
    container.image.digest = { watch: true, value: `sha256:${'c'.repeat(64)}` };
    container.updateRollback = {
      recordedAt: new Date(FIXED_NOW).toISOString(),
      targetDigest: record,
      reason: 'manual-rollback',
      lastError: '',
    };
    const reasons = computeUpdateEligibility(container, context()).blockers.map(
      (blocker) => blocker.reason,
    );
    expect(reasons).not.toContain('no-update-available');
    expect(reasons).not.toContain('last-update-rolled-back');
  });
});
