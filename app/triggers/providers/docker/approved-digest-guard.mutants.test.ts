const mocks = vi.hoisted(() => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mocks.insertAudit }));

import {
  ApprovedDigestMismatchError,
  approvedDigestPullTarget,
  assertApprovedDigest,
} from './approved-digest-guard.js';

// Pins behavior of the approved-digest guard that mutation testing showed was unasserted.
// Equivalent mutants (no observable effect) are listed in the commit report.

const APPROVED = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const NOW = new Date('2026-12-10T12:00:00.000Z');

function approvedContainer(overrides: Record<string, unknown> = {}) {
  return {
    name: 'web',
    watcher: 'local',
    image: { name: 'acme/web' },
    approvedDigest: { digest: APPROVED },
    ...overrides,
  } as never;
}

describe('approvedDigestPullTarget', () => {
  const withApproval = { approvedDigest: { digest: APPROVED } } as never;

  test('binds a tagged image to the approved digest', () => {
    expect(approvedDigestPullTarget(withApproval, 'ghcr.io/acme/web:2.0.0')).toStrictEqual({
      pullReference: `ghcr.io/acme/web@${APPROVED}`,
      repo: 'ghcr.io/acme/web',
      tag: '2.0.0',
    });
  });

  test('a registry port is not mistaken for the tag separator', () => {
    expect(
      approvedDigestPullTarget(withApproval, 'registry.example.test:5000/acme/web:1.2'),
    ).toStrictEqual({
      pullReference: `registry.example.test:5000/acme/web@${APPROVED}`,
      repo: 'registry.example.test:5000/acme/web',
      tag: '1.2',
    });
  });

  test('a port with no tag has nothing to bind', () => {
    expect(
      approvedDigestPullTarget(withApproval, 'registry.example.test:5000/acme/web'),
    ).toBeUndefined();
  });

  test('a one-character tag is still a tag', () => {
    expect(approvedDigestPullTarget(withApproval, 'web:1')).toStrictEqual({
      pullReference: `web@${APPROVED}`,
      repo: 'web',
      tag: '1',
    });
  });

  test('an image with no tag or slash has nothing to bind', () => {
    expect(approvedDigestPullTarget(withApproval, 'nginx')).toBeUndefined();
  });

  test('a trailing colon has no tag to restore', () => {
    expect(approvedDigestPullTarget(withApproval, 'acme/web:')).toBeUndefined();
  });

  test('an image already pinned to a digest has nothing to bind', () => {
    expect(approvedDigestPullTarget(withApproval, `acme/web:2.0.0@${APPROVED}`)).toBeUndefined();
    expect(approvedDigestPullTarget(withApproval, `acme/web@${APPROVED}`)).toBeUndefined();
  });

  test('needs an approval carrying a real digest', () => {
    expect(approvedDigestPullTarget(undefined, 'acme/web:2.0.0')).toBeUndefined();
    expect(approvedDigestPullTarget({} as never, 'acme/web:2.0.0')).toBeUndefined();
    expect(
      approvedDigestPullTarget({ approvedDigest: { digest: 'latest' } } as never, 'acme/web:2.0.0'),
    ).toBeUndefined();
    expect(
      approvedDigestPullTarget({ approvedDigest: { digest: '' } } as never, 'acme/web:2.0.0'),
    ).toBeUndefined();
  });
});

describe('assertApprovedDigest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('lets the install through when the pulled digest is the approved one', () => {
    expect(() =>
      assertApprovedDigest(approvedContainer(), `registry/acme/web:2.0.0@${APPROVED}`, false),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a pull reference that is only the digest still matches', () => {
    expect(() => assertApprovedDigest(approvedContainer(), `@${APPROVED}`, false)).not.toThrow();
  });

  test.each([
    ['no container', undefined, `x@${OTHER}`, false],
    ['a caller-named image', approvedContainer(), `x@${OTHER}`, true],
    ['no approval', approvedContainer({ approvedDigest: undefined }), `x@${OTHER}`, false],
    [
      'a tag-only approval',
      approvedContainer({ approvedDigest: { digest: 'latest' } }),
      'x',
      false,
    ],
    ['an empty approval digest', approvedContainer({ approvedDigest: { digest: '' } }), 'x', false],
  ])('checks nothing for %s', (_label, container, identity, named) => {
    expect(() => assertApprovedDigest(container as never, identity, named)).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a different pulled digest aborts and is audited', () => {
    let thrown: unknown;
    try {
      assertApprovedDigest(approvedContainer(), `registry/acme/web:2.0.0@${OTHER}`, false);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApprovedDigestMismatchError);
    expect((thrown as Error).name).toBe('ApprovedDigestMismatchError');
    const detail = `pulled digest ${OTHER} is not the approved digest ${APPROVED}`;
    expect((thrown as Error).message).toBe(
      `Approved update: ${detail}. The update was not installed; the new digest needs its own approval.`,
    );
    expect(mocks.insertAudit).toHaveBeenCalledTimes(1);
    expect(mocks.insertAudit).toHaveBeenCalledWith({
      id: '',
      timestamp: '2026-12-10T12:00:00.000Z',
      action: 'auto-update-blocked',
      containerName: 'local_web',
      containerImage: 'acme/web',
      status: 'error',
      details: `Approved digest mismatch: ${detail}; install aborted`,
    });
  });

  test('the manifest list digest is not accepted in place of the approved one', () => {
    const container = approvedContainer({
      approvedDigest: { digest: APPROVED, indexDigest: OTHER },
    });
    expect(() => assertApprovedDigest(container, `registry/acme/web@${OTHER}`, false)).toThrow(
      ApprovedDigestMismatchError,
    );
  });

  test.each([
    ['no identity at all', undefined],
    ['an identity with no digest', 'registry/acme/web:2.0.0'],
    ['an identity ending in the separator', 'registry/acme/web:2.0.0@'],
  ])('%s cannot be tied to a digest and aborts', (_label, identity) => {
    let thrown: unknown;
    try {
      assertApprovedDigest(approvedContainer(), identity, false);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApprovedDigestMismatchError);
    const detail = `the pulled digest could not be determined to compare with the approved digest ${APPROVED}`;
    expect((thrown as Error).message).toBe(
      `Approved update: ${detail}. The update was not installed; the new digest needs its own approval.`,
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ details: `Approved digest mismatch: ${detail}; install aborted` }),
    );
  });

  test('the last separator wins when the identity has more than one', () => {
    expect(() =>
      assertApprovedDigest(approvedContainer(), `user@host/acme/web@${APPROVED}`, false),
    ).not.toThrow();
  });

  test('a container with no image still aborts with the guard error and audits no image name', () => {
    expect(() =>
      assertApprovedDigest(approvedContainer({ image: undefined }), `x@${OTHER}`, false),
    ).toThrow(ApprovedDigestMismatchError);
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ containerImage: undefined }),
    );
  });
});
