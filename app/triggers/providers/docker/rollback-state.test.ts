import { beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockGetContainer,
  mockGetContainers,
  mockRetainUpdateRollback,
  mockDiscardUpdateRollback,
  mockUpdateContainer,
  mockWarn,
} = vi.hoisted(() => ({
  mockRetainUpdateRollback: vi.fn(),
  mockDiscardUpdateRollback: vi.fn(),
  mockGetContainer: vi.fn(),
  mockGetContainers: vi.fn(),
  mockUpdateContainer: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../../../store/container.js', () => ({
  getContainer: mockGetContainer,
  getContainers: mockGetContainers,
  updateContainer: mockUpdateContainer,
  retainUpdateRollback: mockRetainUpdateRollback,
  discardUpdateRollback: mockDiscardUpdateRollback,
}));
vi.mock('../../../log/index.js', () => ({
  default: { child: () => ({ warn: mockWarn, info: vi.fn() }) },
}));

import {
  clearUpdateRollback,
  getRollbackCandidateTarget,
  getRunningVersionTarget,
  recordUpdateRollback,
} from './rollback-state.js';

const reference = { id: 'old-id', name: 'web', watcher: 'local' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getRollbackCandidateTarget', () => {
  test('prefers the digest, then the tag, then the fallback', () => {
    expect(getRollbackCandidateTarget({ result: { digest: 'sha256:a', tag: '2' } }, '3')).toBe(
      'sha256:a',
    );
    expect(getRollbackCandidateTarget({ result: { tag: '2' } }, '3')).toBe('2');
    expect(getRollbackCandidateTarget({}, '3')).toBe('3');
    expect(getRollbackCandidateTarget({}, undefined)).toBe('');
  });
});

describe('getRollbackCandidateTarget without digest watch', () => {
  const image = { tag: { value: '1' }, digest: { watch: false } };

  test('names a tag update by its tag, since a later check may resolve no digest', () => {
    expect(
      getRollbackCandidateTarget({ image, result: { digest: 'sha256:a', tag: '2' } }, '3'),
    ).toBe('2');
  });

  test('keeps the digest when the tag did not change or digest watch is on', () => {
    expect(
      getRollbackCandidateTarget({ image, result: { digest: 'sha256:a', tag: '1' } }, '3'),
    ).toBe('sha256:a');
    expect(
      getRollbackCandidateTarget(
        {
          image: { ...image, digest: { watch: true } },
          result: { digest: 'sha256:a', tag: '2' },
        },
        '3',
      ),
    ).toBe('sha256:a');
    expect(getRollbackCandidateTarget({ image, result: { digest: 'sha256:a' } }, '3')).toBe(
      'sha256:a',
    );
  });
});

describe('getRunningVersionTarget', () => {
  test('names the running version by digest with digest watch, otherwise by tag', () => {
    const tag = { value: '2' };
    expect(
      getRunningVersionTarget({ image: { tag, digest: { watch: true, value: 'sha256:r' } } }),
    ).toBe('sha256:r');
    expect(getRunningVersionTarget({ image: { tag, digest: { watch: true } } })).toBe('2');
    expect(
      getRunningVersionTarget({ image: { tag, digest: { watch: false, value: 'sha256:r' } } }),
    ).toBe('2');
    expect(getRunningVersionTarget({})).toBe('');
  });
});

describe('clearUpdateRollback', () => {
  const updateRollback = { targetDigest: '2' };

  test('clears every stored record of the container and the one held for a replacement', () => {
    mockGetContainers.mockReturnValue([
      { id: 'old-id', name: 'web', updateRollback },
      { id: 'new-id', name: 'web', updateRollback },
      { id: 'clean', name: 'web' },
      { id: 'edge-id', name: 'web', agent: 'edge', updateRollback },
    ]);

    clearUpdateRollback(reference);

    expect(mockDiscardUpdateRollback).toHaveBeenCalledWith(reference);
    expect(mockGetContainers).toHaveBeenCalledWith({ name: 'web', watcher: 'local' });
    expect(mockUpdateContainer.mock.calls.map(([stored]) => stored)).toEqual([
      { id: 'old-id', name: 'web', updateRollback: undefined },
      { id: 'new-id', name: 'web', updateRollback: undefined },
    ]);
  });

  test.each([
    [new Error('disk full'), 'disk full'],
    ['disk full', 'disk full'],
  ])('logs a store failure instead of throwing', (failure, message) => {
    mockDiscardUpdateRollback.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => clearUpdateRollback(reference)).not.toThrow();
    expect(mockWarn).toHaveBeenCalledWith(`Cannot clear rollback state for web: ${message}`);
  });
});

describe('recordUpdateRollback', () => {
  test('writes updateRollback onto the container found by id', () => {
    mockGetContainer.mockReturnValue({ id: 'old-id', name: 'web' });

    recordUpdateRollback(reference, {
      targetDigest: 'sha256:bad',
      reason: 'manual-rollback',
    });

    expect(mockUpdateContainer).toHaveBeenCalledWith({
      id: 'old-id',
      name: 'web',
      updateRollback: {
        recordedAt: expect.any(String),
        targetDigest: 'sha256:bad',
        reason: 'manual-rollback',
        lastError: '',
      },
    });
  });

  test('falls back to name and watcher when the id is gone, honouring the agent', () => {
    mockGetContainer.mockReturnValue(undefined);
    mockGetContainers.mockReturnValue([
      { id: 'other-agent', name: 'web', agent: 'edge' },
      { id: 'new-id', name: 'web' },
    ]);

    recordUpdateRollback(
      { ...reference, id: undefined },
      { targetDigest: '2.0.0', reason: 'liveness-failure', lastError: 'boom' },
    );

    expect(mockGetContainers).toHaveBeenCalledWith({ name: 'web', watcher: 'local' });
    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'new-id',
        updateRollback: expect.objectContaining({ lastError: 'boom' }),
      }),
    );
  });

  test('holds the record for the replacement while the store has neither container', () => {
    mockGetContainer.mockReturnValue(undefined);
    mockGetContainers.mockReturnValue([]);

    recordUpdateRollback(reference, { targetDigest: 'x', reason: 'r' });

    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(mockRetainUpdateRollback).toHaveBeenCalledWith(
      reference,
      expect.objectContaining({ targetDigest: 'x' }),
    );
  });

  test('holds the record when only the removed container is stored', () => {
    mockGetContainer.mockReturnValue({ id: 'old-id', name: 'web' });

    recordUpdateRollback(reference, { targetDigest: 'x', reason: 'r' });

    expect(mockRetainUpdateRollback).toHaveBeenCalledTimes(1);
  });

  test('writes straight to a replacement that is already stored', () => {
    mockGetContainer.mockReturnValue(undefined);
    mockGetContainers.mockReturnValue([{ id: 'new-id', name: 'web' }]);

    recordUpdateRollback(reference, { targetDigest: 'x', reason: 'r' });

    expect(mockUpdateContainer).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-id' }));
    expect(mockRetainUpdateRollback).not.toHaveBeenCalled();
  });

  test.each([
    [new Error('db locked'), 'db locked'],
    ['plain failure', 'plain failure'],
  ])('logs a store failure instead of throwing (%s)', (thrown, text) => {
    mockGetContainer.mockReturnValue({ id: 'old-id' });
    mockUpdateContainer.mockImplementation(() => {
      throw thrown;
    });

    expect(() => recordUpdateRollback(reference, { targetDigest: 'x', reason: 'r' })).not.toThrow();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining(text));
  });
});
