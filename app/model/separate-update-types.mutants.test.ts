import type { Container } from './container.js';
import { selectCandidateWithinThreshold } from './separate-update-types.js';

const candidates = {
  patch: { tag: '1.2.9', semverDiff: 'patch' },
  minor: { tag: '1.5.0', semverDiff: 'minor' },
};

function createContainer(overrides: Record<string, unknown>): Container {
  return {
    id: 'c1',
    name: 'test',
    watcher: 'local',
    image: { tag: { value: '1.2.3', semver: true } },
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '3.0.0', semverDiff: 'major' },
    result: { tag: '3.0.0', updateCandidates: candidates },
    ...overrides,
  } as unknown as Container;
}

describe('selectCandidateWithinThreshold mutants', () => {
  test('returns the container untouched when it has no result at all', () => {
    const container = createContainer({ result: undefined });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('returns the container untouched when it has no update kind', () => {
    const container = createContainer({ updateKind: undefined });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('never swaps in a candidate for an unknown update kind', () => {
    const container = createContainer({ updateKind: { kind: 'unknown' } });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('never swaps in a candidate for a digest update the threshold filters out', () => {
    const container = createContainer({
      updateKind: { kind: 'digest', localValue: 'a', remoteValue: 'b' },
    });
    expect(selectCandidateWithinThreshold(container, 'minor-no-digest')).toBe(container);
  });

  test('returns the container untouched when no update is available', () => {
    const container = createContainer({ updateAvailable: false });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('an index digest is dropped, not copied as undefined, when the candidate has no digest', () => {
    const container = createContainer({
      result: {
        tag: '3.0.0',
        updateCandidates: { minor: { tag: '1.5.0', semverDiff: 'minor', indexDigest: 'sha256:i' } },
      },
    });
    const selected = selectCandidateWithinThreshold(container, 'minor');

    expect(selected.result?.tag).toBe('1.5.0');
    expect(Object.keys(selected.result ?? {})).not.toContain('digest');
    expect(Object.keys(selected.result ?? {})).not.toContain('indexDigest');
  });

  test('a candidate with a digest but no index digest carries no indexDigest key', () => {
    const container = createContainer({
      result: {
        tag: '3.0.0',
        updateCandidates: { minor: { tag: '1.5.0', semverDiff: 'minor', digest: 'sha256:d' } },
      },
    });
    const selected = selectCandidateWithinThreshold(container, 'minor');

    expect(selected.result?.digest).toBe('sha256:d');
    expect(Object.keys(selected.result ?? {})).not.toContain('indexDigest');
  });

  test('a selected candidate carries the original candidates and the running tag', () => {
    const container = createContainer({});
    const selected = selectCandidateWithinThreshold(container, 'minor');
    expect(selected.result?.updateCandidates).toBe(candidates);
    expect(selected.updateKind?.localValue).toBe('1.2.3');
  });
});
