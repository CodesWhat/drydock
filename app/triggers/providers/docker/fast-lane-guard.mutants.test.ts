const mocks = vi.hoisted(() => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mocks.insertAudit }));

import {
  assertAdmittedDigest,
  assertFastLaneDigest,
  FastLaneDigestMismatchError,
  MaturityDigestMismatchError,
} from './fast-lane-guard.js';

// Pins behavior of the fast lane and maturity digest guards that mutation testing showed was
// unasserted. Equivalent mutants (no observable effect) are listed in the commit report.

const QUALIFIED = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const INDEX = `sha256:${'c'.repeat(64)}`;
const ADMITTED = `sha256:${'d'.repeat(64)}`;
const ADMITTED_INDEX = `sha256:${'e'.repeat(64)}`;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const FAST_LANE = { fixedIds: ['CVE-1'], fixedCount: 1, fixedCritical: 1, fixedHigh: 0 };

function container(overrides: Record<string, unknown> = {}) {
  return {
    name: 'web',
    watcher: 'local',
    image: { name: 'acme/web' },
    result: { tag: '2.0.0', digest: QUALIFIED },
    ...overrides,
  } as never;
}

const fastLaned = (overrides: Record<string, unknown> = {}) =>
  container({ securityFastLane: FAST_LANE, ...overrides });
const matured = (overrides: Record<string, unknown> = {}) =>
  container({ updatePolicy: { maturityMode: 'mature' }, ...overrides });

function catchError(run: () => void): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the guard to throw');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('assertFastLaneDigest', () => {
  test.each([
    ['no container', undefined, false],
    ['no fast lane flag', container(), false],
    ['a caller-named image', fastLaned(), true],
  ])('checks nothing for %s', (_label, subject, named) => {
    expect(() => assertFastLaneDigest(subject as never, `x@${OTHER}`, named)).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a retag aborts, with an exact message and audit record', () => {
    const error = catchError(() =>
      assertFastLaneDigest(fastLaned(), `r/acme/web:2.0.0@${OTHER}`, false),
    );
    const detail = `pulled digest ${OTHER} does not match the qualifying candidate ${QUALIFIED}`;
    expect(error).toBeInstanceOf(FastLaneDigestMismatchError);
    expect(error.name).toBe('FastLaneDigestMismatchError');
    expect(error.message).toBe(
      `Security fast lane: ${detail}. The update was not installed and will be re-evaluated on the next scan.`,
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith({
      id: '',
      timestamp: '2026-12-10T12:00:00.000Z',
      action: 'security-fast-lane',
      containerName: 'local_web',
      containerImage: 'acme/web',
      status: 'error',
      details: `Security fast lane digest mismatch: ${detail}; install aborted`,
    });
  });

  test('an undeterminable pull aborts with its own wording', () => {
    for (const identity of [undefined, 'r/acme/web:2.0.0', 'r/acme/web:2.0.0@']) {
      mocks.insertAudit.mockClear();
      const error = catchError(() => assertFastLaneDigest(fastLaned(), identity, false));
      const detail = `the pulled digest could not be determined to compare with the qualifying candidate ${QUALIFIED}`;
      expect(error).toBeInstanceOf(FastLaneDigestMismatchError);
      expect(error.message).toContain(`Security fast lane: ${detail}.`);
      expect(mocks.insertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          details: `Security fast lane digest mismatch: ${detail}; install aborted`,
        }),
      );
    }
  });

  test('a digest-only pull reference still matches the qualifying digest', () => {
    expect(() => assertFastLaneDigest(fastLaned(), `@${QUALIFIED}`, false)).not.toThrow();
  });

  test('a candidate with no recorded digest cannot be matched by an undeterminable pull', () => {
    const subject = fastLaned({ result: { tag: '2.0.0' } });
    expect(() => assertFastLaneDigest(subject, 'r/acme/web:2.0.0', false)).toThrow(
      FastLaneDigestMismatchError,
    );
  });

  test('a container with no result aborts with the guard error, not a type error', () => {
    const error = catchError(() =>
      assertFastLaneDigest(fastLaned({ result: undefined }), `r/acme/web@${OTHER}`, false),
    );
    expect(error).toBeInstanceOf(FastLaneDigestMismatchError);
    expect(error.message).toContain('candidate undefined');
  });

  test('a container with no image audits no image name', () => {
    expect(() =>
      assertFastLaneDigest(fastLaned({ image: undefined }), `r/acme/web@${OTHER}`, false),
    ).toThrow(FastLaneDigestMismatchError);
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ containerImage: undefined }),
    );
  });

  test('the index digest is accepted only when it is a real digest', () => {
    const real = fastLaned({ result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: INDEX } });
    expect(() => assertFastLaneDigest(real, `r/acme/web@${INDEX}`, false)).not.toThrow();

    const tagLike = fastLaned({
      result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: 'latest' },
    });
    expect(() => assertFastLaneDigest(tagLike, 'r/acme/web@latest', false)).toThrow(
      FastLaneDigestMismatchError,
    );
  });
});

describe('assertAdmittedDigest', () => {
  test.each([
    ['no container', undefined, false],
    ['a caller-named image', fastLaned({ maturityAdmission: { digest: ADMITTED } }), true],
  ])('checks nothing for %s', (_label, subject, named) => {
    expect(() => assertAdmittedDigest(subject as never, `x@${OTHER}`, named)).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a container under no policy is not checked', () => {
    expect(() => assertAdmittedDigest(container(), `x@${OTHER}`, false)).not.toThrow();
    expect(() =>
      assertAdmittedDigest(
        container({ updatePolicy: { maturityMode: 'all' } }),
        `x@${OTHER}`,
        false,
      ),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a fast lane retag is reported as a fast lane mismatch', () => {
    expect(() => assertAdmittedDigest(fastLaned(), `x@${OTHER}`, false)).toThrow(
      FastLaneDigestMismatchError,
    );
  });

  test('a fast lane container with no controller admission skips the maturity check', () => {
    const subject = fastLaned({ updatePolicy: { maturityMode: 'mature' } });
    expect(() => assertAdmittedDigest(subject, `x@${QUALIFIED}`, false)).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('a controller admission is still checked after the fast lane passes', () => {
    const subject = fastLaned({ maturityAdmission: { digest: ADMITTED } });
    const error = catchError(() => assertAdmittedDigest(subject, `x@${QUALIFIED}`, false));
    expect(error).toBeInstanceOf(MaturityDigestMismatchError);
    expect(mocks.insertAudit).toHaveBeenCalledTimes(1);
  });

  describe('maturity policy', () => {
    test('a mature container whose pulled digest moved aborts, with exact message and audit', () => {
      const error = catchError(() => assertAdmittedDigest(matured(), `x@${OTHER}`, false));
      const detail = `pulled digest ${OTHER} is not the candidate ${QUALIFIED} that cleared the maturity policy`;
      expect(error).toBeInstanceOf(MaturityDigestMismatchError);
      expect(error.name).toBe('MaturityDigestMismatchError');
      expect(error.message).toBe(
        `Maturity policy: ${detail}. The update was not installed and the new digest will be evaluated from the start of its own maturity window on the next scan.`,
      );
      expect(mocks.insertAudit).toHaveBeenCalledWith({
        id: '',
        timestamp: '2026-12-10T12:00:00.000Z',
        action: 'auto-update-blocked',
        containerName: 'local_web',
        containerImage: 'acme/web',
        status: 'error',
        details: `Maturity digest mismatch: ${detail}; install aborted`,
      });
    });

    test('the candidate digest, or its index digest, passes', () => {
      const withIndex = matured({
        result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: INDEX },
      });
      expect(() => assertAdmittedDigest(withIndex, `x@${QUALIFIED}`, false)).not.toThrow();
      expect(() => assertAdmittedDigest(withIndex, `x@${INDEX}`, false)).not.toThrow();
    });

    test('a tag-like index digest is not accepted', () => {
      const tagLike = matured({
        result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: 'latest' },
      });
      expect(() => assertAdmittedDigest(tagLike, 'x@latest', false)).toThrow(
        MaturityDigestMismatchError,
      );
    });

    test('a pull whose digest cannot be determined is left to the post-pull binding policy', () => {
      expect(() => assertAdmittedDigest(matured(), undefined, false)).not.toThrow();
      expect(() => assertAdmittedDigest(matured(), 'x:2.0.0', false)).not.toThrow();
      expect(mocks.insertAudit).not.toHaveBeenCalled();
    });

    test('a candidate with no immutable digest has nothing to bind to', () => {
      for (const result of [{ tag: '2.0.0' }, { tag: '2.0.0', digest: 'latest' }, undefined]) {
        expect(() => assertAdmittedDigest(matured({ result }), `x@${OTHER}`, false)).not.toThrow();
      }
      expect(mocks.insertAudit).not.toHaveBeenCalled();
    });

    test('a container with no image audits no image name', () => {
      expect(() =>
        assertAdmittedDigest(matured({ image: undefined }), `x@${OTHER}`, false),
      ).toThrow(MaturityDigestMismatchError);
      expect(mocks.insertAudit).toHaveBeenCalledWith(
        expect.objectContaining({ containerImage: undefined }),
      );
    });
  });

  describe('controller admission', () => {
    test('applies without any local policy and is judged on its own digest', () => {
      const subject = container({ maturityAdmission: { digest: ADMITTED } });
      const error = catchError(() => assertAdmittedDigest(subject, `x@${QUALIFIED}`, false));
      expect(error).toBeInstanceOf(MaturityDigestMismatchError);
      expect(error.message).toContain(
        `pulled digest ${QUALIFIED} is not the candidate ${ADMITTED} that cleared the maturity policy`,
      );
      expect(() => assertAdmittedDigest(subject, `x@${ADMITTED}`, false)).not.toThrow();
    });

    test('uses the admission index digest, not the container record', () => {
      const subject = container({
        maturityAdmission: { digest: ADMITTED, indexDigest: ADMITTED_INDEX },
        result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: INDEX },
      });
      expect(() => assertAdmittedDigest(subject, `x@${ADMITTED_INDEX}`, false)).not.toThrow();
      expect(() => assertAdmittedDigest(subject, `x@${INDEX}`, false)).toThrow(
        MaturityDigestMismatchError,
      );
    });

    test('an admission with no index digest accepts only its digest, whatever the record says', () => {
      const subject = container({
        maturityAdmission: { digest: ADMITTED },
        result: { tag: '2.0.0', digest: QUALIFIED, indexDigest: INDEX },
      });
      expect(() => assertAdmittedDigest(subject, `x@${INDEX}`, false)).toThrow(
        MaturityDigestMismatchError,
      );
    });

    test('an admission with a non-immutable digest has nothing to bind to', () => {
      const subject = container({ maturityAdmission: { digest: 'latest' } });
      expect(() => assertAdmittedDigest(subject, `x@${OTHER}`, false)).not.toThrow();
    });

    test('an admission outranks a local policy that is not mature', () => {
      const subject = container({
        updatePolicy: { maturityMode: 'all' },
        maturityAdmission: { digest: ADMITTED },
      });
      expect(() => assertAdmittedDigest(subject, `x@${OTHER}`, false)).toThrow(
        MaturityDigestMismatchError,
      );
    });
  });
});
