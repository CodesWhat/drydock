import * as container from './container.js';
import { daysToMs } from './maturity-policy.js';

const HEX_64 = 'a'.repeat(64);
const OTHER_HEX_64 = 'b'.repeat(64);
const RUNNING_DIGEST = `sha256:${'a'.repeat(64)}`;
const CANDIDATE_DIGEST = `sha256:${'b'.repeat(64)}`;
const UI_MATURITY_ENV = 'DD_UI_MATURITY_THRESHOLD_DAYS';

type Loose = Record<string, any>;

function build(overrides: Loose = {}): Loose {
  return {
    id: 'container-mutants-123456789',
    name: 'mutants',
    watcher: 'test',
    image: {
      id: 'image-mutants-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    ...overrides,
  };
}

function withImage(imageOverrides: Loose, overrides: Loose = {}): Loose {
  const base = build();
  return build({ image: { ...base.image, ...imageOverrides }, ...overrides });
}

const summary = { unknown: 1, low: 2, medium: 3, high: 4, critical: 5 };

function scanFixture(overrides: Loose = {}): Loose {
  return {
    scanner: 'trivy',
    image: 'organization/image:1.0.0',
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'passed',
    blockSeverities: ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
    blockingCount: 0,
    summary,
    vulnerabilities: [],
    ...overrides,
  };
}

describe('validate: security scan schema', () => {
  test('round-trips a fully populated scan', () => {
    const scan = scanFixture({
      imageDigest: RUNNING_DIGEST,
      scannedRef: `organization/image@${RUNNING_DIGEST}`,
      severityIds: { critical: ['CVE-1'], high: ['CVE-2', 'CVE-3'] },
      relativeGate: {
        decision: 'blocked',
        reason: 'candidate-worse',
        currentSummary: summary,
      },
      error: 'partial failure',
      lastFailure: { failedAt: '2026-01-02T00:00:00.000Z', error: 'scanner timed out' },
      vulnerabilities: [
        {
          id: 'CVE-1',
          target: 'alpine',
          packageName: 'openssl',
          installedVersion: '1.0',
          fixedVersion: '1.1',
          severity: 'LOW',
          title: 'title',
          primaryUrl: 'https://example.test/CVE-1',
          scanners: ['trivy', 'grype'],
        },
      ],
    });

    const validated = container.validate(build({ security: { scan, updateScan: scan } }));

    expect(validated.security?.scan).toEqual(scan);
    expect(validated.security?.updateScan).toEqual(scan);
  });

  test.each(['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])(
    'accepts %s as a vulnerability severity',
    (severity) => {
      const scan = scanFixture({ vulnerabilities: [{ id: 'CVE-1', severity }] });

      const validated = container.validate(build({ security: { scan } }));

      expect(validated.security?.scan?.vulnerabilities[0].severity).toBe(severity);
    },
  );

  test.each(['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])(
    'accepts %s as a block severity',
    (severity) => {
      const scan = scanFixture({ blockSeverities: [severity] });

      const validated = container.validate(build({ security: { scan } }));

      expect(validated.security?.scan?.blockSeverities).toEqual([severity]);
    },
  );

  test.each(['passed', 'blocked', 'error'])('accepts %s as a scan status', (status) => {
    const validated = container.validate(build({ security: { scan: scanFixture({ status }) } }));

    expect(validated.security?.scan?.status).toBe(status);
  });

  test.each(['passed', 'blocked'])('accepts %s as a relative gate decision', (decision) => {
    const relativeGate = { decision, reason: 'no-worse-than-current' };

    const validated = container.validate(
      build({ security: { scan: scanFixture({ relativeGate }) } }),
    );

    expect(validated.security?.scan?.relativeGate).toEqual(relativeGate);
  });

  test.each(['no-worse-than-current', 'candidate-worse', 'current-scan-unavailable'])(
    'accepts %s as a relative gate reason',
    (reason) => {
      const relativeGate = { decision: 'passed', reason };

      const validated = container.validate(
        build({ security: { scan: scanFixture({ relativeGate }) } }),
      );

      expect(validated.security?.scan?.relativeGate).toEqual(relativeGate);
    },
  );

  test('keeps the recorded severity id lists', () => {
    const severityIds = { critical: ['CVE-1'], high: [] };

    const validated = container.validate(
      build({ security: { scan: scanFixture({ severityIds }) } }),
    );

    expect(validated.security?.scan?.severityIds).toEqual(severityIds);
  });

  test('rejects severity id lists that omit a bucket', () => {
    expect(() =>
      container.validate(
        build({ security: { scan: scanFixture({ severityIds: { critical: [] } }) } }),
      ),
    ).toThrow(/Error when validating container properties/);
  });

  test('rejects a scan summary that omits a severity count', () => {
    const incomplete = { unknown: 0, low: 0, medium: 0, high: 0 };

    expect(() =>
      container.validate(build({ security: { scan: scanFixture({ summary: incomplete }) } })),
    ).toThrow(/Error when validating container properties/);
  });

  test('rejects a relative gate without a reason', () => {
    expect(() =>
      container.validate(
        build({
          security: { scan: scanFixture({ relativeGate: { decision: 'passed' } }) },
        }),
      ),
    ).toThrow(/Error when validating container properties/);
  });
});

describe('validate: signature and sbom schemas', () => {
  function signature(status: string) {
    return {
      verifier: 'cosign',
      image: 'organization/image:1.0.0',
      verifiedAt: '2026-01-01T00:00:00.000Z',
      status,
      keyless: true,
      signatures: 1,
    };
  }

  test.each(['verified', 'unverified', 'error'])('accepts %s as a signature status', (status) => {
    const validated = container.validate(build({ security: { signature: signature(status) } }));

    expect(validated.security?.signature?.status).toBe(status);
  });

  function sbom(overrides: Loose = {}) {
    return {
      generator: 'trivy',
      image: 'organization/image:1.0.0',
      generatedAt: '2026-01-01T00:00:00.000Z',
      status: 'generated',
      formats: ['spdx-json', 'cyclonedx-json'],
      documents: { 'spdx-json': {} },
      ...overrides,
    };
  }

  test.each(['generated', 'error'])('accepts %s as an sbom status', (status) => {
    const validated = container.validate(build({ security: { sbom: sbom({ status }) } }));

    expect(validated.security?.sbom?.status).toBe(status);
  });

  const documentRef = (key: string, sha256 = HEX_64) => ({ key, sha256, bytes: 12 });

  test('accepts stored document refs for both formats', () => {
    const documentRefs = {
      'spdx-json': documentRef(`sbom/${HEX_64}/spdx-json.json`),
      'cyclonedx-json': documentRef(`sbom/${HEX_64}/${OTHER_HEX_64}/cyclonedx-json.json`),
    };

    const validated = container.validate(
      build({ security: { sbom: sbom({ documents: undefined, documentRefs }) } }),
    );

    expect(validated.security?.sbom?.documentRefs).toEqual(documentRefs);
  });

  test('rejects a document ref that omits its size', () => {
    const documentRefs = { 'spdx-json': { key: `sbom/${HEX_64}/spdx-json.json`, sha256: HEX_64 } };

    expect(() =>
      container.validate(
        build({ security: { sbom: sbom({ documents: undefined, documentRefs }) } }),
      ),
    ).toThrow(/Error when validating container properties/);
  });

  test.each([
    ['a prefix before the sbom directory', `x/sbom/${HEX_64}/spdx-json.json`],
    ['trailing text after the file name', `sbom/${HEX_64}/spdx-json.json.bak`],
    ['a short digest directory', `sbom/${'a'.repeat(63)}/spdx-json.json`],
    ['an unknown format file', `sbom/${HEX_64}/other.json`],
  ])('rejects a document ref key with %s', (_label, key) => {
    const documentRefs = { 'spdx-json': documentRef(key) };

    expect(() =>
      container.validate(
        build({ security: { sbom: sbom({ documents: undefined, documentRefs }) } }),
      ),
    ).toThrow(/Error when validating container properties/);
  });

  test.each([
    ['a leading character', `g${HEX_64}`],
    ['a trailing character', `${HEX_64}z`],
    ['uppercase hex', 'A'.repeat(64)],
  ])('rejects a document ref sha256 with %s', (_label, sha256) => {
    const documentRefs = { 'spdx-json': documentRef(`sbom/${HEX_64}/spdx-json.json`, sha256) };

    expect(() =>
      container.validate(
        build({ security: { sbom: sbom({ documents: undefined, documentRefs }) } }),
      ),
    ).toThrow(/Error when validating container properties/);
  });

  test('requires either documents or document refs', () => {
    expect(() =>
      container.validate(build({ security: { sbom: sbom({ documents: undefined }) } })),
    ).toThrow(/Error when validating container properties/);
  });
});

describe('validate: update policy and result schema', () => {
  test('accepts declarative policy layers from env and labels', () => {
    const updatePolicyDeclarative = {
      env: { skipTags: ['1.0.1'], maturityMode: 'mature', maturityMinAgeDays: 14 },
      label: { skipDigests: [CANDIDATE_DIGEST], maturitySkipReleases: 2 },
    };

    const validated = container.validate(build({ updatePolicyDeclarative }));

    expect(validated.updatePolicyDeclarative).toEqual(updatePolicyDeclarative);
  });

  test.each([
    ['env', { env: { maturityMode: 'bogus' } }],
    ['label', { label: { skipTags: 'not-a-list' } }],
  ])('rejects an invalid %s declarative policy layer', (_layer, updatePolicyDeclarative) => {
    expect(() => container.validate(build({ updatePolicyDeclarative }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test.each([1, 30, 365])('accepts a %i day maturity minimum on the policy', (days) => {
    const validated = container.validate(build({ updatePolicy: { maturityMinAgeDays: days } }));

    expect(validated.updatePolicy?.maturityMinAgeDays).toBe(days);
  });

  test.each([0, 366])('rejects a %i day maturity minimum on the policy', (days) => {
    expect(() => container.validate(build({ updatePolicy: { maturityMinAgeDays: days } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('keeps a short head digest on channel maturity', () => {
    const channelMaturity = {
      source: 'channel',
      channel: 'latest',
      anchorDigest: 'sha256:abc',
      successors: 2,
      coldStart: false,
      targetDigest: CANDIDATE_DIGEST,
      targetFirstSeenAt: '2026-01-01T00:00:00.000Z',
      lag: true,
      headDigest: 'sha256:def',
      lagDegraded: false,
    };

    const validated = container.validate(build({ result: { tag: '1.0.0', channelMaturity } }));

    expect(validated.result?.channelMaturity).toEqual(channelMaturity);
  });

  test('accepts a prerelease update kind and the mature and established levels as input', () => {
    const validated = container.validate(
      build({
        updateKind: { kind: 'tag', semverDiff: 'prerelease' },
        updateMaturityLevel: 'mature',
      }),
    );
    const established = container.validate(build({ updateMaturityLevel: 'established' }));

    expect(validated.updateMaturityLevel).toBe('mature');
    expect(established.updateMaturityLevel).toBe('established');
  });

  test('rejects an image registry without a url', () => {
    const image = { ...build().image, registry: { name: 'hub' } };

    expect(() => container.validate(build({ image }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('keeps the registry details of the image', () => {
    const image = {
      ...build().image,
      registry: {
        name: 'hub',
        url: 'https://hub',
        lookupImage: 'mirror/organization/image',
        lookupUrl: 'https://mirror',
      },
    };

    const validated = container.validate(build({ image }));

    expect(validated.image.registry.name).toBe('hub');
    expect(validated.image.registry.url).toBe('https://hub');
    expect(validated.image.registry.lookupImage).toBe('mirror/organization/image');
  });
});

describe('validate: invalid containers fail validation rather than crash', () => {
  test('rejects null', () => {
    expect(() => container.validate(null)).toThrow(/Error when validating container properties/);
  });

  test('rejects null current release notes', () => {
    expect(() => container.validate(build({ currentReleaseNotes: null }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('rejects a null update result', () => {
    expect(() => container.validate(build({ result: null }))).toThrow(
      /Error when validating container properties/,
    );
  });
});

describe('validate: computed properties', () => {
  test('has no link property without a link template', () => {
    const validated = container.validate(build({ result: { tag: '1.0.1' } }));

    expect(Object.keys(validated)).not.toContain('link');
    expect(Object.keys(validated.result ?? {})).not.toContain('link');
  });

  test('exposes enumerable links on the container and its result', () => {
    const validated = container.validate(
      build({
        linkTemplate: 'https://example.test/${original}',
        result: { tag: '1.0.1' },
      }),
    );

    expect(Object.keys(validated)).toContain('link');
    expect(Object.keys(validated.result ?? {})).toContain('link');
    expect({ ...validated }.link).toBe('https://example.test/1.0.0');
    expect({ ...(validated.result ?? {}) }.link).toBe('https://example.test/1.0.1');
  });

  test('leaves every version part empty when the tag is not semver', () => {
    const validated = container.validate(
      withImage(
        { tag: { value: '1.2.3-rc.1', semver: false } },
        { linkTemplate: 'v${major}-${minor}-${patch}-${prerelease}' },
      ),
    );

    expect(validated.link).toBe('v---');
  });

  test('fills the version parts when the tag is semver', () => {
    const validated = container.validate(
      withImage(
        { tag: { value: '1.2.3-rc.1', semver: true } },
        { linkTemplate: 'v${major}-${minor}-${patch}-${prerelease}' },
      ),
    );

    expect(validated.link).toBe('v1-2-3-rc');
  });

  test('keeps resultChanged writable, configurable and out of enumeration', () => {
    const validated = container.validate(build());

    expect(Object.getOwnPropertyDescriptor(validated, 'resultChanged')).toMatchObject({
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const replacement = () => true;
    validated.resultChanged = replacement;
    expect(validated.resultChanged).toBe(replacement);
  });

  test('is not given a security fast lane verdict when no update is pending', () => {
    const scan = (digest: string, ids: string[]) => ({
      scanner: 'trivy',
      image: `organization/image@${digest}`,
      scannedRef: `organization/image@${digest}`,
      imageDigest: digest,
      scannedAt: '2026-01-01T00:00:00.000Z',
      status: 'blocked',
      blockSeverities: ['CRITICAL', 'HIGH'],
      blockingCount: ids.length,
      summary,
      vulnerabilities: ids.map((id) => ({ id, severity: 'CRITICAL' })),
      severityIds: { critical: ids, high: [] },
    });
    const input = withImage(
      { digest: { watch: false, value: RUNNING_DIGEST } },
      {
        labels: { 'dd.security.fastlane': 'true' },
        result: { tag: '1.0.0', digest: CANDIDATE_DIGEST },
        security: {
          scan: scan(RUNNING_DIGEST, ['CVE-1']),
          updateScan: scan(CANDIDATE_DIGEST, []),
        },
      },
    );

    const validated = container.validate(input);

    expect(container.testable_hasRawUpdate(validated as never)).toBe(false);
    expect(validated.securityFastLane).toBeUndefined();
  });
});

describe('update kind computation', () => {
  test('tag update needs both an image and a result', () => {
    const noResult = build();
    const noImage = { ...build(), image: undefined, result: { tag: '2.0.0' } };

    expect(container.testable_getRawTagUpdate(noResult as never).kind).toBe('unknown');
    expect(container.testable_getRawTagUpdate(noImage as never).kind).toBe('unknown');
  });

  test('digest update needs both an image and a result', () => {
    const noResult = withImage({ digest: { watch: true, value: 'sha256:a' } });
    const noImage = { ...build(), image: undefined, result: { digest: 'sha256:b' } };

    expect(container.testable_getRawDigestUpdate(noResult as never).kind).toBe('unknown');
    expect(container.testable_getRawDigestUpdate(noImage as never).kind).toBe('unknown');
  });

  test('a tag change on a non-semver tag is a tag update with an unknown semver diff', () => {
    const input = withImage(
      { tag: { value: '1.0.0', semver: false } },
      { result: { tag: '2.0.0' } },
    );

    expect(container.testable_getRawTagUpdate(input as never)).toEqual({
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
      semverDiff: 'unknown',
    });
  });

  test('a tag change on a semver tag reports the semver diff', () => {
    const input = withImage(
      { tag: { value: '1.0.0', semver: true } },
      { result: { tag: '2.0.0' } },
    );

    expect(container.testable_getRawTagUpdate(input as never).semverDiff).toBe('major');
  });

  test('digest update ignores an image without a digest object', () => {
    const input = withImage({ digest: undefined }, { result: { digest: 'sha256:b' } });

    expect(container.testable_getRawDigestUpdate(input as never).kind).toBe('unknown');
  });

  test('digest update ignores an image with no running digest value', () => {
    const input = withImage({ digest: { watch: true } }, { result: { digest: 'sha256:b' } });

    expect(container.testable_getRawDigestUpdate(input as never).kind).toBe('unknown');
  });

  test('digest update ignores a result with no candidate digest', () => {
    const input = withImage(
      { digest: { watch: true, value: 'sha256:a' } },
      { result: { tag: '1.0.0' } },
    );

    expect(container.testable_getRawDigestUpdate(input as never).kind).toBe('unknown');
  });

  test('digest update reports both digests when they differ on a watched image', () => {
    const input = withImage(
      { digest: { watch: true, value: 'sha256:a' } },
      { result: { digest: 'sha256:b' } },
    );

    expect(container.testable_getRawDigestUpdate(input as never)).toEqual({
      kind: 'digest',
      localValue: 'sha256:a',
      remoteValue: 'sha256:b',
      semverDiff: 'unknown',
    });
  });
});

describe('raw update detection', () => {
  test('no update when the running image has no tag details', () => {
    const input = withImage({ tag: undefined }, { result: { tag: '2.0.0' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no tag comparison when the running tag has no value', () => {
    const input = withImage({ tag: {} }, { result: { tag: '2.0.0' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no update when neither side carries a created date', () => {
    const input = withImage({}, { result: { tag: '1.0.0' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no update when only the result carries a created date', () => {
    const input = withImage({}, { result: { tag: '1.0.0', created: '2026-01-01T00:00:00.000Z' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no update when only the image carries a created date', () => {
    const input = withImage({ created: '2026-01-01T00:00:00.000Z' }, { result: { tag: '1.0.0' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('a different created date alone is an update', () => {
    const input = withImage(
      { created: '2026-01-01T00:00:00.000Z' },
      { result: { tag: '1.0.0', created: '2026-02-01T00:00:00.000Z' } },
    );

    expect(container.hasRawUpdate(input as never)).toBe(true);
  });

  test('no update when a watched digest has no running value', () => {
    const input = withImage({ digest: { watch: true } }, { result: { tag: '1.0.0', digest: 'x' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('a differing watched digest is an update', () => {
    const input = withImage(
      { digest: { watch: true, value: 'sha256:a' } },
      { result: { tag: '1.0.0', digest: 'sha256:b' } },
    );

    expect(container.hasRawUpdate(input as never)).toBe(true);
  });

  test('no update without an image or a result', () => {
    expect(container.hasRawUpdate({ ...build(), image: undefined } as never)).toBe(false);
    expect(container.hasRawUpdate(build() as never)).toBe(false);
  });
});

describe('update suppression', () => {
  const NOW = new Date('2026-06-15T12:00:00.000Z');

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a skipped digest list does not suppress a tag update', () => {
    const input = build({ updatePolicy: { skipDigests: ['2.0.0'] } });

    expect(
      container.testable_isUpdateSuppressed(
        input as never,
        {
          kind: 'tag',
          remoteValue: '2.0.0',
        } as never,
      ),
    ).toBe(false);
  });

  test('a skipped digest list suppresses the matching digest update', () => {
    const input = build({ updatePolicy: { skipDigests: [CANDIDATE_DIGEST] } });

    expect(
      container.testable_isUpdateSuppressed(
        input as never,
        {
          kind: 'digest',
          remoteValue: CANDIDATE_DIGEST,
        } as never,
      ),
    ).toBe(true);
  });

  test.each([
    ['a millisecond in the future', 1, true],
    ['exactly now', 0, false],
    ['a millisecond in the past', -1, false],
  ])('a snooze ending %s', (_label, offsetMs, suppressed) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const input = build({
      updatePolicy: { snoozeUntil: new Date(NOW.getTime() + offsetMs).toISOString() },
    });

    expect(
      container.testable_isUpdateSuppressed(input as never, { kind: 'unknown' } as never),
    ).toBe(suppressed);
  });
});

describe('update maturity level boundaries', () => {
  const NOW = new Date('2026-06-15T12:00:00.000Z');
  let previousEnv: string | undefined;

  beforeEach(() => {
    previousEnv = process.env[UI_MATURITY_ENV];
    delete process.env[UI_MATURITY_ENV];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (previousEnv === undefined) {
      delete process.env[UI_MATURITY_ENV];
    } else {
      process.env[UI_MATURITY_ENV] = previousEnv;
    }
  });

  function levelAtAge(ageMs: number, overrides: Loose = {}) {
    const validated = container.validate(
      build({
        result: { tag: '1.0.1' },
        updateDetectedAt: new Date(NOW.getTime() - ageMs).toISOString(),
        ...overrides,
      }),
    );
    return { level: validated.updateMaturityLevel, age: validated.updateAge };
  }

  test('an update exactly thirty days old is established', () => {
    expect(levelAtAge(daysToMs(30))).toEqual({ level: 'established', age: daysToMs(30) });
  });

  test('an update a millisecond short of thirty days old is mature', () => {
    expect(levelAtAge(daysToMs(30) - 1).level).toBe('mature');
  });

  test('an update exactly seven days old is mature', () => {
    expect(levelAtAge(daysToMs(7)).level).toBe('mature');
  });

  test('an update a millisecond short of seven days old is hot', () => {
    expect(levelAtAge(daysToMs(7) - 1).level).toBe('hot');
  });

  test('the policy minimum age moves the hot to mature boundary', () => {
    const policy = { updatePolicy: { maturityMinAgeDays: 3 } };

    expect(levelAtAge(daysToMs(3), policy).level).toBe('mature');
    expect(levelAtAge(daysToMs(3) - 1, policy).level).toBe('hot');
  });
});

describe('compose identity and retention keys', () => {
  const composeLabels = (project: string, service: string) => ({
    labels: {
      'com.docker.compose.project': project,
      'com.docker.compose.service': service,
    },
  });

  test('a compose project and service pair is returned when both are non-empty', () => {
    expect(container.getComposeProjectService(composeLabels('stack', 'web'))).toEqual({
      project: 'stack',
      service: 'web',
    });
  });

  test('an empty compose project is not a pair', () => {
    expect(container.getComposeProjectService(composeLabels('', 'web'))).toBeUndefined();
  });

  test('an empty compose service is not a pair', () => {
    expect(container.getComposeProjectService(composeLabels('stack', ''))).toBeUndefined();
  });

  test('a non-string container id has no retention key', () => {
    expect(container.deriveContainerIdRetentionKey({ id: 42 } as never)).toBeUndefined();
    expect(container.deriveContainerIdRetentionKey({} as never)).toBeUndefined();
    expect(container.deriveContainerIdRetentionKey({ id: '' } as never)).toBeUndefined();
  });

  test('a string container id has an id-prefixed retention key', () => {
    expect(container.deriveContainerIdRetentionKey({ id: 'abc' } as never)).toBe('id::abc');
  });
});

describe('validate: numeric policy bounds', () => {
  const MIN_AGE_MAX = 365;
  const layers: Array<[string, (policy: Loose) => Loose]> = [
    ['updatePolicy', (policy) => ({ updatePolicy: policy })],
    ['updatePolicyOverrides', (policy) => ({ updatePolicyOverrides: policy })],
    ['declarative env layer', (policy) => ({ updatePolicyDeclarative: { env: policy } })],
    ['declarative label layer', (policy) => ({ updatePolicyDeclarative: { label: policy } })],
  ];
  const bounds: Array<[string, number[], number[]]> = [
    ['maturitySkipReleases', [0, 1, 100], [-1, 101]],
    ['maturityReleaseFallbackDays', [0, 1, 365], [-1, 366]],
  ];

  describe.each(layers)('%s', (_name, wrap) => {
    test.each(bounds)('%s accepts its whole range', (field, accepted) => {
      for (const value of accepted) {
        expect(() => container.validate(build(wrap({ [field]: value })))).not.toThrow();
      }
    });

    test.each(bounds)('%s rejects out of range values', (field, _accepted, rejected) => {
      for (const value of rejected) {
        expect(() => container.validate(build(wrap({ [field]: value })))).toThrow(
          /Error when validating container properties/,
        );
      }
    });

    test('maturityMinAgeDays accepts its whole range', () => {
      for (const value of [1, 2, MIN_AGE_MAX]) {
        expect(() => container.validate(build(wrap({ maturityMinAgeDays: value })))).not.toThrow();
      }
    });

    test('maturityMinAgeDays rejects out of range values', () => {
      for (const value of [0, MIN_AGE_MAX + 1]) {
        expect(() => container.validate(build(wrap({ maturityMinAgeDays: value })))).toThrow(
          /Error when validating container properties/,
        );
      }
    });

    test.each(['all', 'mature'])('maturityMode accepts %s', (maturityMode) => {
      expect(() => container.validate(build(wrap({ maturityMode })))).not.toThrow();
    });

    test('maturityMode rejects an unknown mode', () => {
      expect(() => container.validate(build(wrap({ maturityMode: 'sometimes' })))).toThrow(
        /Error when validating container properties/,
      );
    });
  });
});

describe('validate: policy sources, group policy and dependencies', () => {
  test.each(['env', 'group', 'label', 'override'])('accepts %s as a policy source', (source) => {
    const updatePolicySources = {
      skipTags: source,
      skipDigests: source,
      maturityMode: source,
      maturityMinAgeDays: source,
      maturitySkipReleases: source,
      maturityReleaseFallbackDays: source,
    };

    const validated = container.validate(build({ updatePolicySources }));

    expect(validated.updatePolicySources).toEqual(updatePolicySources);
  });

  test('rejects an unknown policy source', () => {
    expect(() =>
      container.validate(build({ updatePolicySources: { skipTags: 'nowhere' } })),
    ).toThrow(/Error when validating container properties/);
  });

  const groupPolicy = (actions: Loose) => ({
    id: 'group-1',
    group: 'web',
    revision: 1,
    updatePolicy: { skipTags: ['1.0.1'] },
    actions,
  });

  test.each(['manual', 'notify'])('accepts %s as a group update mode', (updateMode) => {
    const policy = groupPolicy({ updateMode, exclude: ['web'] });

    expect(container.validate(build({ groupPolicy: policy })).groupPolicy).toEqual(policy);
  });

  test('rejects an unknown group update mode', () => {
    expect(() =>
      container.validate(build({ groupPolicy: groupPolicy({ updateMode: 'auto' }) })),
    ).toThrow(/Error when validating container properties/);
  });

  test.each(['label', 'compose', 'override'])('accepts %s as a dependency source', (source) => {
    const validated = container.validate(build({ dependsOn: ['db'], dependsOnSource: source }));

    expect(validated.dependsOnSource).toBe(source);
  });

  test.each(['update', 'restart'])('accepts %s as a dependency action', (action) => {
    const validated = container.validate(build({ dependsOnAction: action }));

    expect(validated.dependsOnAction).toBe(action);
  });

  test('rejects an unknown dependency source and action', () => {
    expect(() => container.validate(build({ dependsOnSource: 'guess' }))).toThrow(
      /Error when validating container properties/,
    );
    expect(() => container.validate(build({ dependsOnAction: 'stop' }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('accepts a security fast lane verdict carried in with a stored container', () => {
    const securityFastLane = {
      fixedIds: ['CVE-1'],
      fixedCount: 3,
      fixedCritical: 2,
      fixedHigh: 1,
    };

    expect(() => container.validate(build({ securityFastLane }))).not.toThrow();
  });

  test.each([
    ['without ids', { fixedCount: 1, fixedCritical: 1, fixedHigh: 0 }],
    ['with a zero count', { fixedIds: ['CVE-1'], fixedCount: 0, fixedCritical: 0, fixedHigh: 0 }],
    [
      'with a negative high count',
      { fixedIds: ['a'], fixedCount: 1, fixedCritical: 0, fixedHigh: -1 },
    ],
  ])('rejects a security fast lane verdict %s', (_label, securityFastLane) => {
    expect(() => container.validate(build({ securityFastLane }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('accepts label owned bookkeeping and rejects an incomplete one', () => {
    const labelOwned = { v: 1, declared: {}, declaredSources: {}, sources: {} };

    expect(container.validate(build({ labelOwned })).labelOwned).toEqual(labelOwned);
    expect(() => container.validate(build({ labelOwned: { v: 1 } }))).toThrow(
      /Error when validating container properties/,
    );
    expect(() => container.validate(build({ labelOwned: { ...labelOwned, v: 2 } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('accepts an update rollback record with empty reason and error', () => {
    const updateRollback = {
      recordedAt: '2026-01-01T00:00:00.000Z',
      targetDigest: CANDIDATE_DIGEST,
      reason: '',
      lastError: '',
    };

    expect(container.validate(build({ updateRollback })).updateRollback).toEqual(updateRollback);
  });

  test('rejects an update rollback record without a target digest', () => {
    const updateRollback = { recordedAt: '2026-01-01T00:00:00.000Z', reason: '', lastError: '' };

    expect(() => container.validate(build({ updateRollback }))).toThrow(
      /Error when validating container properties/,
    );
  });
});

describe('validate: image and result schema details', () => {
  test('defaults the tag to non-semver and the digest to unwatched', () => {
    const validated = container.validate(withImage({ tag: { value: '1.0.0' }, digest: {} }));

    expect(validated.image.tag.semver).toBe(false);
    expect(validated.image.digest.watch).toBe(false);
  });

  test('rejects a digest with a non boolean watch flag', () => {
    expect(() => container.validate(withImage({ digest: { watch: 'maybe' } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('keeps release maturity with ordinary version and family strings', () => {
    const releaseMaturity = { version: '1.2.3', family: '1.x', earlierReleases: 3 };

    const validated = container.validate(build({ result: { tag: '1.0.0', releaseMaturity } }));

    expect(validated.result?.releaseMaturity).toEqual(releaseMaturity);
  });

  test('rejects a release maturity version over 256 characters', () => {
    const releaseMaturity = { version: 'v'.repeat(257), family: '1.x', earlierReleases: 3 };

    expect(() => container.validate(build({ result: { tag: '1.0.0', releaseMaturity } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('keeps a no update reason', () => {
    const validated = container.validate(
      build({ result: { tag: '1.0.0', noUpdateReason: 'pinned by policy' } }),
    );

    expect(validated.result?.noUpdateReason).toBe('pinned by policy');
  });

  test.each(['major', 'minor', 'patch'])('accepts %s as an update insight kind', (kind) => {
    const updateInsight = { tag: '2.0.0', kind };

    const validated = container.validate(build({ result: { tag: '2.0.0', updateInsight } }));

    expect(validated.result?.updateInsight).toEqual(updateInsight);
  });

  test.each(['tag', 'digest', 'unknown'])('accepts %s as an update kind', (kind) => {
    expect(() => container.validate(build({ updateKind: { kind } }))).not.toThrow();
  });

  test.each(['major', 'minor', 'patch', 'prerelease', 'unknown'])(
    'accepts %s as a semver diff',
    (semverDiff) => {
      expect(() =>
        container.validate(build({ updateKind: { kind: 'tag', semverDiff } })),
      ).not.toThrow();
    },
  );

  test('rejects a vulnerability without an id', () => {
    const scan = scanFixture({ vulnerabilities: [{ severity: 'LOW' }] });

    expect(() => container.validate(build({ security: { scan } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('rejects a scan failure record without an error', () => {
    const scan = scanFixture({ lastFailure: { failedAt: '2026-01-02T00:00:00.000Z' } });

    expect(() => container.validate(build({ security: { scan } }))).toThrow(
      /Error when validating container properties/,
    );
  });

  test('rejects a cyclonedx document ref with a bad key', () => {
    const sbom = {
      generator: 'syft',
      image: 'organization/image:1.0.0',
      generatedAt: '2026-01-01T00:00:00.000Z',
      status: 'generated',
      formats: ['cyclonedx-json'],
      documentRefs: { 'cyclonedx-json': { key: 'elsewhere.json', sha256: HEX_64, bytes: 1 } },
    };

    expect(() => container.validate(build({ security: { sbom } }))).toThrow(
      /Error when validating container properties/,
    );
  });
});

describe('validate: release notes', () => {
  const notes = (overrides: Loose = {}) => ({
    title: 'v2',
    body: 'changes',
    url: 'https://example.test/releases/2',
    publishedAt: '2026-01-01T00:00:00.000Z',
    provider: 'github',
    ...overrides,
  });

  test.each(['github', 'gitlab', 'gitea'])('keeps %s release notes', (provider) => {
    const currentReleaseNotes = notes({ provider });

    const validated = container.validate(
      build({ currentReleaseNotes, result: { tag: '2.0.0', releaseNotes: notes({ provider }) } }),
    );

    expect(validated.currentReleaseNotes).toEqual(currentReleaseNotes);
    expect(validated.result?.releaseNotes).toEqual(currentReleaseNotes);
  });

  test.each(['http://example.test/releases/2', 'https://example.test/releases/2'])(
    'keeps release notes linking to %s',
    (url) => {
      const validated = container.validate(
        build({
          currentReleaseNotes: notes({ url }),
          result: { tag: '2.0.0', releaseNotes: notes({ url }) },
        }),
      );

      expect(validated.currentReleaseNotes?.url).toBe(url);
      expect(validated.result?.releaseNotes?.url).toBe(url);
    },
  );

  test.each(['javascript:alert(1)', 'ftp://example.test/releases/2', 'data:text/html,hello'])(
    'drops release notes linking to %s instead of rejecting the container',
    (url) => {
      const validated = container.validate(
        build({
          currentReleaseNotes: notes({ url }),
          result: { tag: '2.0.0', releaseNotes: notes({ url }) },
        }),
      );

      expect(validated.currentReleaseNotes).toBeUndefined();
      expect(validated.result?.releaseNotes).toBeUndefined();
      expect(validated.result?.tag).toBe('2.0.0');
    },
  );

  test('rejects release notes without a title', () => {
    expect(() =>
      container.validate(build({ currentReleaseNotes: notes({ title: undefined }) })),
    ).toThrow(/Error when validating container properties/);
  });

  test('rejects release notes from an unknown provider', () => {
    expect(() =>
      container.validate(build({ currentReleaseNotes: notes({ provider: 'svn' }) })),
    ).toThrow(/Error when validating container properties/);
  });
});

describe('local build containers', () => {
  test('are recognised only by an explicit local image flag', () => {
    expect(container.isLocalBuildContainer({ image: { isLocalImage: true } } as never)).toBe(true);
    expect(container.isLocalBuildContainer({ image: { isLocalImage: false } } as never)).toBe(
      false,
    );
    expect(container.isLocalBuildContainer({} as never)).toBe(false);
    expect(container.isLocalBuildContainer(undefined)).toBe(false);
  });

  test('the refusal message tells the user to rebuild', () => {
    expect(container.LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE).toBe(
      'This container runs a locally built image. A base image update is notification-only; rebuild the image to apply it.',
    );
  });
});

describe('raw update detection: created dates and digest guards', () => {
  test('no update when both sides carry the same created date', () => {
    const created = '2026-01-01T00:00:00.000Z';
    const input = withImage({ created }, { result: { tag: '1.0.0', created } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no update for an image without a digest object', () => {
    const input = withImage({ digest: undefined }, { result: { tag: '1.0.0', digest: 'x' } });

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });

  test('no update when a watched digest has no candidate digest', () => {
    const input = withImage(
      { digest: { watch: true, value: 'sha256:a' } },
      { result: { tag: '1.0.0' } },
    );

    expect(container.hasRawUpdate(input as never)).toBe(false);
  });
});

describe('update age and maturity are enumerable computed properties', () => {
  test('exposes both on a container with a pending update', () => {
    const validated = container.validate(
      build({ result: { tag: '1.0.1' }, updateDetectedAt: new Date().toISOString() }),
    );

    expect(Object.keys(validated)).toEqual(
      expect.arrayContaining(['updateAge', 'updateMaturityLevel']),
    );
  });
});

describe('result change detection', () => {
  const changed = (current: unknown, other: unknown) =>
    container.testable_resultChangedFunction.call(
      { result: current } as never,
      {
        result: other,
      } as never,
    );

  test('missing results on either side compare as unchanged against an empty result', () => {
    expect(changed(undefined, {})).toBe(false);
    expect(changed({}, undefined)).toBe(false);
    expect(changed(undefined, undefined)).toBe(false);
  });

  test.each([
    ['tag', { tag: 'a' }, { tag: 'b' }],
    ['suggested tag', { suggestedTag: 'a' }, { suggestedTag: 'b' }],
    ['digest', { digest: 'a' }, { digest: 'b' }],
    ['created date', { created: 'a' }, { created: 'b' }],
  ])('a different %s is a change', (_label, current, other) => {
    expect(changed(current, other)).toBe(true);
  });

  test('a container to compare against is required for "unchanged"', () => {
    expect(container.testable_resultChangedFunction.call({ result: {} } as never, undefined)).toBe(
      true,
    );
  });
});

describe('candidate identity', () => {
  test('keeps created only when the candidate has no digest', () => {
    expect(container.getCandidateIdentityFields({ tag: '1', created: 'c1' })).toEqual({
      tag: '1',
      digest: undefined,
      created: 'c1',
    });
    expect(container.getCandidateIdentityFields({ tag: '1', digest: 'd', created: 'c1' })).toEqual({
      tag: '1',
      digest: 'd',
      created: undefined,
    });
  });

  test('a different created date changes the identity of a digest-less candidate', () => {
    expect(
      container.hasCandidateIdentityChanged(
        { tag: '1', created: 'c1' },
        { tag: '1', created: 'c2' },
      ),
    ).toBe(true);
    expect(
      container.hasCandidateIdentityChanged(
        { tag: '1', digest: 'd', created: 'c1' },
        { tag: '1', digest: 'd', created: 'c2' },
      ),
    ).toBe(false);
  });
});

describe('container identity keys', () => {
  test('need a string watcher and a string name', () => {
    expect(
      container.deriveContainerIdentityKey({ watcher: undefined, name: 'web' } as never),
    ).toBeUndefined();
    expect(
      container.deriveContainerIdentityKey({ watcher: 5, name: 'web' } as never),
    ).toBeUndefined();
    expect(
      container.deriveContainerIdentityKey({ watcher: 'local', name: undefined } as never),
    ).toBeUndefined();
    expect(
      container.deriveContainerIdentityKey({ watcher: 'local', name: 7 } as never),
    ).toBeUndefined();
    expect(
      container.deriveContainerIdentityKey({ watcher: '', name: 'web' } as never),
    ).toBeUndefined();
    expect(
      container.deriveContainerIdentityKey({ watcher: 'local', name: '' } as never),
    ).toBeUndefined();
  });

  test('joins agent, watcher and name', () => {
    expect(
      container.deriveContainerIdentityKey({
        agent: 'edge',
        watcher: 'local',
        name: 'web',
      } as never),
    ).toBe('edge::local::web');
    expect(container.deriveContainerIdentityKey({ watcher: 'local', name: 'web' } as never)).toBe(
      '::local::web',
    );
  });
});
