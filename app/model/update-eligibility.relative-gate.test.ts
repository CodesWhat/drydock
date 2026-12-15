import { ddEnvVars } from '../configuration/index.js';
import type { Container } from './container.js';
import { computeUpdateEligibility, type UpdateEligibilityContext } from './update-eligibility.js';

const FIXED_NOW = new Date('2026-04-23T12:00:00.000Z').getTime();
const BLOCKING = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
const CLEAN = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 };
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

function makeContainer(security: Record<string, unknown>): Container {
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
    result: { tag: '1.1.0' },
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

const noWorseCandidate = scan({
  image: 'nginx:1.1.0',
  status: 'passed',
  relativeGate: { decision: 'passed', reason: 'no-worse-than-current', currentSummary: BLOCKING },
});

afterEach(() => {
  delete ddEnvVars.DD_SECURITY_GATE_RELATIVE;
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
      const container = makeContainer({
        scan: scan(),
        updateScan: scan({ image: 'nginx:1.1.0', status: 'passed', summary: CLEAN }),
      });
      expect(securityBlocker(container)).toBeUndefined();
    });

    test('a worse candidate stays blocked with the standard hint', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: scan({
          image: 'nginx:1.1.0',
          relativeGate: { decision: 'blocked', reason: 'candidate-worse' },
        }),
      });
      expect(securityBlocker(container)?.actionHint).toBe(
        'Lower the scan severity threshold before updating.',
      );
    });

    test('no candidate scan keeps the hard blocker and says to scan the candidate', () => {
      const blocker = securityBlocker(makeContainer({ scan: scan() }));
      expect(blocker).toMatchObject({
        reason: 'security-scan-blocked',
        severity: 'hard',
        actionable: true,
        actionHint: NOT_SCANNED_HINT,
      });
      expect(blocker?.message).toContain('has not been scanned');
    });

    test('a scan of an older candidate counts as no candidate scan', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: { ...noWorseCandidate, image: 'nginx:1.0.5' },
      });
      expect(securityBlocker(container)?.actionHint).toBe(NOT_SCANNED_HINT);
    });

    test('an errored candidate scan of this candidate keeps the standard blocker', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: scan({ image: 'nginx:1.1.0', status: 'error' }),
      });
      expect(securityBlocker(container)?.actionHint).toBe(
        'Lower the scan severity threshold before updating.',
      );
    });

    test('a running scan that is not blocked never blocks', () => {
      const container = makeContainer({ scan: scan({ status: 'passed' }) });
      expect(securityBlocker(container)).toBeUndefined();
    });
  });

  describe('off', () => {
    test('a blocked running scan with no candidate scan keeps the original blocker', () => {
      expect(securityBlocker(makeContainer({ scan: scan() }))).toMatchObject({
        message: 'Security scan is blocking this update (critical/high vulnerabilities).',
        actionHint: 'Lower the scan severity threshold before updating.',
      });
    });

    test('a candidate that passed outright does not clear a blocked running scan', () => {
      const container = makeContainer({
        scan: scan(),
        updateScan: scan({ image: 'nginx:1.1.0', status: 'passed', summary: CLEAN }),
      });
      expect(securityBlocker(container)?.actionHint).toBe(
        'Lower the scan severity threshold before updating.',
      );
    });

    test('a stored relative pass still clears the running scan', () => {
      const container = makeContainer({ scan: scan(), updateScan: noWorseCandidate });
      expect(securityBlocker(container)).toBeUndefined();
    });
  });
});
