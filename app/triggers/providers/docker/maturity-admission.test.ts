import { parseMaturityAdmission, resolveMaturityAdmission } from './maturity-admission.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const INDEX = `sha256:${'c'.repeat(64)}`;

describe('resolveMaturityAdmission', () => {
  test('captures the admitted digest for an enforced maturity policy', () => {
    expect(
      resolveMaturityAdmission({
        updatePolicy: { maturityMode: 'mature' },
        result: { tag: '2.0.0', digest: DIGEST },
      } as never),
    ).toStrictEqual({ digest: DIGEST });
  });

  test('carries a real multi-arch index digest along', () => {
    expect(
      resolveMaturityAdmission({
        updatePolicy: { maturityMode: 'mature' },
        result: { tag: '2.0.0', digest: DIGEST, indexDigest: INDEX },
      } as never),
    ).toStrictEqual({ digest: DIGEST, indexDigest: INDEX });
  });

  test('drops an index digest that is not a real digest', () => {
    expect(
      resolveMaturityAdmission({
        updatePolicy: { maturityMode: 'mature' },
        result: { tag: '2.0.0', digest: DIGEST, indexDigest: 'latest' },
      } as never),
    ).toStrictEqual({ digest: DIGEST });
  });

  test('has nothing to admit when maturity is not enforced', () => {
    expect(
      resolveMaturityAdmission({
        updatePolicy: { maturityMode: 'all' },
        result: { tag: '2.0.0', digest: DIGEST },
      } as never),
    ).toBeUndefined();
    expect(
      resolveMaturityAdmission({ result: { tag: '2.0.0', digest: DIGEST } } as never),
    ).toBeUndefined();
  });

  test('has nothing to bind to without a real recorded digest', () => {
    expect(
      resolveMaturityAdmission({
        updatePolicy: { maturityMode: 'mature' },
        result: { tag: '2.0.0', digest: 'latest' },
      } as never),
    ).toBeUndefined();
    expect(
      resolveMaturityAdmission({ updatePolicy: { maturityMode: 'mature' } } as never),
    ).toBeUndefined();
  });
});

describe('parseMaturityAdmission', () => {
  test('accepts a digest with and without an index digest', () => {
    expect(parseMaturityAdmission({ digest: DIGEST })).toStrictEqual({ digest: DIGEST });
    expect(parseMaturityAdmission({ digest: DIGEST, indexDigest: INDEX })).toStrictEqual({
      digest: DIGEST,
      indexDigest: INDEX,
    });
  });

  test('keeps only the two known fields', () => {
    expect(parseMaturityAdmission({ digest: DIGEST, extra: 'x' })).toStrictEqual({
      digest: DIGEST,
    });
  });

  test('drops an index digest that is not a real digest', () => {
    expect(parseMaturityAdmission({ digest: DIGEST, indexDigest: 'nope' })).toStrictEqual({
      digest: DIGEST,
    });
  });

  test.each([
    undefined,
    null,
    'sha256:abc',
    42,
    [],
    {},
    { digest: 'latest' },
    { digest: 42 },
    { indexDigest: INDEX },
  ])('rejects %j', (value) => {
    expect(parseMaturityAdmission(value)).toBeUndefined();
  });
});
