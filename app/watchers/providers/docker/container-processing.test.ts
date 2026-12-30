import { validate } from '../../../model/container.js';
import { suggest } from '../../../tag/suggest.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { watchContainer } from './container-processing.js';
import { findNewVersion } from './image-comparison.js';
import { enrichContainerWithReleaseNotes } from './release-notes-enrichment.js';

const eventMocks = vi.hoisted(() => ({
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
}));

const maturityGateWatchMocks = vi.hoisted(() => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));

const registryMocks = vi.hoisted(() => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', () => eventMocks);

vi.mock('../../../registry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../registry/index.js')>();
  return { ...actual, getState: registryMocks.getState };
});

vi.mock('../../../tag/suggest.js', () => ({ suggest: vi.fn().mockReturnValue(null) }));

vi.mock('../../../maturity/gate-watch.js', () => maturityGateWatchMocks);

const channelObserverMocks = vi.hoisted(() => ({
  applyChannelMaturity: vi.fn(),
}));

vi.mock('../../../maturity/channel-observer.js', () => channelObserverMocks);

vi.mock('./release-notes-enrichment.js', () => ({
  enrichContainerWithReleaseNotes: vi.fn().mockResolvedValue(undefined),
}));

function createDependencies(findNewVersion: ReturnType<typeof vi.fn>) {
  return {
    ensureLogger: vi.fn(),
    log: {
      child: vi.fn(() => ({
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      })),
    },
    findNewVersion,
    mapContainerToContainerReport: vi.fn((container) => ({
      container,
      changed: false,
    })),
  };
}

function createValidatedContainer(overrides: Record<string, unknown> = {}) {
  return validate(
    createContainerFixture({
      image: {
        id: 'image-123456789',
        registry: {
          name: 'registry',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.3.0',
          semver: true,
        },
        digest: {
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
      },
      ...overrides,
    }),
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('watchContainer error result preservation', () => {
  test('preserves the previous result and detected update state across an error write', async () => {
    const originalResult = { tag: '1.4.0', digest: 'sha256:abc' };
    const originalUpdateKind = {
      kind: 'tag' as const,
      localValue: '1.3.0',
      remoteValue: '1.4.0',
      semverDiff: 'minor' as const,
    };
    const originalCurrentReleaseNotes = {
      title: 'Version 1.3.0',
      body: 'Previously fetched release notes',
      url: 'https://example.com/releases/1.3.0',
      publishedAt: '2026-01-01T00:00:00.000Z',
      provider: 'github' as const,
    };
    const container = createValidatedContainer({
      result: originalResult,
      currentReleaseNotes: originalCurrentReleaseNotes,
    });
    const dependencies = createDependencies(vi.fn().mockRejectedValue(new Error('ETIMEDOUT')));

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('ETIMEDOUT');
    expect(report.container.result).toEqual(originalResult);
    expect(report.container.updateAvailable).toBe(true);
    expect(report.container.updateKind).toEqual(originalUpdateKind);
    expect(report.container.currentReleaseNotes).toEqual(originalCurrentReleaseNotes);
    // The E2E symptom was the report never persisting (the TypeError escaped
    // before the emit) — pin that the persistence path actually ran.
    expect(eventMocks.emitContainerReport).toHaveBeenCalledTimes(1);
    expect(eventMocks.emitContainerReport).toHaveBeenCalledWith(report);
  });

  test('restores the previous result on a validated container without writing to getter-only properties', async () => {
    const previousResult = { tag: '1.4.0' };
    const previousCurrentReleaseNotes = {
      title: 'Version 1.2.0',
      body: 'Previously fetched release notes',
      url: 'https://example.com/releases/1.2.0',
      publishedAt: '2026-01-01T00:00:00.000Z',
      provider: 'github' as const,
    };
    const container = createValidatedContainer({
      image: {
        id: 'image-123456789',
        registry: {
          name: 'registry',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.2.0',
          semver: true,
        },
        digest: {
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
      },
      result: previousResult,
      currentReleaseNotes: previousCurrentReleaseNotes,
    });
    const dependencies = createDependencies(
      vi.fn().mockRejectedValue(new Error('registry timeout')),
    );

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('registry timeout');
    expect(report.container.result).toEqual(previousResult);
    expect(report.container.currentReleaseNotes).toEqual(previousCurrentReleaseNotes);
    expect(report.container.updateAvailable).toBe(true);
  });

  // Behavior pin: a successful cycle replaces stale data and clears the old error.
  test('clears a stale error and replaces the result after a successful watch', async () => {
    const container = createValidatedContainer({
      error: { message: 'old error' },
      result: { tag: '1.3.0' },
    });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.4.0' }));

    const report = await watchContainer(container, dependencies);

    expect(report.container.error).toBeUndefined();
    expect(report.container.result?.tag).toBe('1.4.0');
  });

  // Behavior pin: the fix must only restore a result when a previous result existed.
  test('handles a first failing cycle without creating a result', async () => {
    const originalUpdateKind = {
      kind: 'unknown' as const,
      localValue: undefined,
      remoteValue: undefined,
      semverDiff: 'unknown' as const,
    };
    const container = createValidatedContainer({
      result: undefined,
    });
    const dependencies = createDependencies(vi.fn().mockRejectedValue(new Error('ETIMEDOUT')));

    const report = await watchContainer(container, dependencies);

    expect(report.container.result).toBeUndefined();
    expect(report.container.updateAvailable).toBe(false);
    expect(report.container.updateKind).toEqual(originalUpdateKind);
    expect(report.container.error?.message).toBe('ETIMEDOUT');
  });

  test('keeps a fresh comparison when only release-notes enrichment fails', async () => {
    const container = createValidatedContainer({
      result: { tag: '1.3.0' },
    });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.4.0' }));
    vi.mocked(enrichContainerWithReleaseNotes).mockRejectedValueOnce(
      new Error('notes fetch failed'),
    );

    const report = await watchContainer(container, dependencies);

    expect(report.container.result?.tag).toBe('1.4.0');
    expect(report.container.error?.message).toBe('notes fetch failed');
  });
});

describe('watchContainer lookup error handling (#1590)', () => {
  test('stores the lookup error and keeps the previously detected update', async () => {
    const previous = { tag: '1.3.0', digest: 'sha256:newer' };
    const container = createValidatedContainer({ result: previous });
    const dependencies = createDependencies(
      vi.fn().mockResolvedValue({ tag: '1.3.0', lookupError: 'registry unavailable' }),
    );

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('registry unavailable');
    expect(report.container.result).toEqual(previous);
    expect(report.container.result).not.toHaveProperty('lookupError');
  });

  test('keeps a newer tag found this cycle and still stores the lookup error', async () => {
    const container = createValidatedContainer({ result: { tag: '1.3.0' } });
    const dependencies = createDependencies(
      vi.fn().mockResolvedValue({ tag: '1.4.0', lookupError: 'digest lookup failed' }),
    );

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('digest lookup failed');
    expect(report.container.result).toEqual({ tag: '1.4.0' });
  });

  test('stores the lookup error on a first cycle with no previous result', async () => {
    const container = createValidatedContainer({ result: undefined });
    const dependencies = createDependencies(
      vi.fn().mockResolvedValue({
        tag: '1.3.0',
        lookupError: 'no configured registry matches registry.example.com',
      }),
    );

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe(
      'no configured registry matches registry.example.com',
    );
    expect(report.container.result).toEqual({ tag: '1.3.0' });
  });
});

describe('watchContainer digest lookup failure with unresolvable local anchors', () => {
  // These run the real findNewVersion against a stubbed registry, so they cover
  // handleDigestWatch clearing the remote digest when every anchor fails to normalize.
  function mockEveryAnchorFailing() {
    const getImageManifestDigest = vi
      .fn()
      .mockResolvedValueOnce({
        digest: 'sha256:platform',
        indexDigest: 'sha256:index-remote',
        version: 2,
      })
      .mockRejectedValue(new Error('anchor manifest unknown'));
    registryMocks.getState.mockReturnValue({
      registry: {
        registry: {
          getTags: vi.fn().mockResolvedValue(['16-alpine']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: <T>(image: T) => image,
        },
      },
    });
  }

  function createDigestWatchedContainer(result?: Record<string, unknown>) {
    return createValidatedContainer({
      image: {
        id: 'image-123456789',
        registry: { name: 'registry', url: 'https://hub' },
        name: 'library/postgres',
        tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
        digest: {
          watch: true,
          repo: 'sha256:anchor-a',
          repoDigests: ['sha256:anchor-a', 'sha256:anchor-b'],
          value: 'sha256:anchor-a',
        },
        architecture: 'amd64',
        os: 'linux',
      },
      tagFamily: 'strict',
      result,
    });
  }

  test('a fresh container shows no update and carries the error when every anchor failed to normalize', async () => {
    mockEveryAnchorFailing();
    const container = createDigestWatchedContainer(undefined);
    const dependencies = createDependencies(findNewVersion);

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('anchor manifest unknown');
    expect(report.container.result?.digest).toBeUndefined();
    expect(report.container.result?.indexDigest).toBeUndefined();
    expect(report.container.updateAvailable).toBe(false);
  });

  test('a previous update verdict is kept when every anchor failed to normalize', async () => {
    mockEveryAnchorFailing();
    const previous = { tag: '16-alpine', digest: 'sha256:platform-newer' };
    const container = createDigestWatchedContainer(previous);
    const dependencies = createDependencies(findNewVersion);

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('anchor manifest unknown');
    expect(report.container.result).toEqual(previous);
    expect(report.container.updateAvailable).toBe(true);
  });

  test('a stored false digest verdict for an unchanged remote is dropped when every anchor failed to normalize', async () => {
    mockEveryAnchorFailing();
    // Stored by an earlier build: the remote platform digest of an unchanged image
    // against a local digest.value that never normalized.
    const previous = {
      tag: '16-alpine',
      digest: 'sha256:platform',
      indexDigest: 'sha256:index-remote',
    };
    const container = createDigestWatchedContainer(previous);
    const dependencies = createDependencies(findNewVersion);

    const report = await watchContainer(container, dependencies);

    expect(report.container.error?.message).toBe('anchor manifest unknown');
    expect(report.container.result?.tag).toBe('16-alpine');
    expect(report.container.result?.digest).toBeUndefined();
    expect(report.container.result?.indexDigest).toBeUndefined();
    expect(report.container.result).not.toHaveProperty('unresolvedDigest');
    expect(report.container.updateAvailable).toBe(false);
  });
});

test.each([['1.9.0'], [null]])(
  'keeps the suggestion from a manual check (%j) when a poll writes later',
  async (newer) => {
    const pending = Promise.withResolvers<void>();
    const comparing = Promise.withResolvers<void>();
    channelObserverMocks.applyChannelMaturity.mockImplementationOnce(() => {
      comparing.resolve();
      return pending.promise;
    });
    registryMocks.getState.mockReturnValue({
      registry: {
        registry: {
          getTags: vi.fn().mockResolvedValue(['1.3.0']),
          match: () => true,
          normalizeImage: (image) => image,
        },
      },
    });
    vi.mocked(suggest).mockReturnValueOnce('1.3.0').mockReturnValueOnce(newer);
    const container = createValidatedContainer();
    container.image.tag = { value: 'latest', semver: false };
    const manual = createValidatedContainer({ image: structuredClone(container.image) });
    const dependencies = createDependencies(findNewVersion);

    const poll = watchContainer(container, dependencies);
    await Promise.race([comparing.promise, poll]);
    await watchContainer(manual, dependencies);
    pending.resolve();

    const report = await poll;
    expect(report.container.result?.suggestedTag).toBe(newer ?? undefined);
    expect(dependencies.mapContainerToContainerReport).toHaveBeenLastCalledWith(
      report.container,
      expect.any(Number),
    );
  },
);

describe('watchContainer stale scan gating (DR-72)', () => {
  test('skips the store write and report emission when isScanStale reports the scan is stale', async () => {
    const container = createValidatedContainer({ result: { tag: '1.3.0' } });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.4.0' }));
    const isScanStale = vi.fn().mockReturnValue(true);

    const report = await watchContainer(container, { ...dependencies, isScanStale });

    expect(isScanStale).toHaveBeenCalled();
    expect(dependencies.mapContainerToContainerReport).not.toHaveBeenCalled();
    expect(maturityGateWatchMocks.maybeEmitMaturityGateCleared).not.toHaveBeenCalled();
    expect(eventMocks.emitContainerReport).not.toHaveBeenCalled();
    expect(eventMocks.emitContainerReports).not.toHaveBeenCalled();
    expect(report).toEqual({ container, changed: false });
  });

  test('still writes the store and emits the report when isScanStale reports the scan is current', async () => {
    const container = createValidatedContainer({ result: { tag: '1.3.0' } });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.4.0' }));
    const isScanStale = vi.fn().mockReturnValue(false);

    const report = await watchContainer(container, { ...dependencies, isScanStale });

    expect(isScanStale).toHaveBeenCalled();
    expect(dependencies.mapContainerToContainerReport).toHaveBeenCalledTimes(1);
    expect(eventMocks.emitContainerReport).toHaveBeenCalledWith(report);
  });
});

describe('watchContainer maturity-cleared hook', () => {
  test('awaits the maturity-cleared detection helper with the persisted container before emitting the report', async () => {
    const callOrder: string[] = [];
    maturityGateWatchMocks.maybeEmitMaturityGateCleared.mockImplementationOnce(async () => {
      callOrder.push('maturity');
      return true;
    });
    eventMocks.emitContainerReport.mockImplementationOnce(async () => {
      callOrder.push('report');
    });
    const persistedContainer = createValidatedContainer({ result: { tag: '1.4.0' } });
    const container = createValidatedContainer({ result: { tag: '1.3.0' } });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.4.0' }));
    dependencies.mapContainerToContainerReport.mockReturnValueOnce({
      container: persistedContainer,
      changed: true,
    });

    await watchContainer(container, dependencies);

    expect(callOrder).toEqual(['maturity', 'report']);
    expect(maturityGateWatchMocks.maybeEmitMaturityGateCleared).toHaveBeenCalledWith(
      persistedContainer,
    );
    expect(eventMocks.emitContainerReport).toHaveBeenCalledWith(
      expect.objectContaining({ container: persistedContainer }),
    );
  });
});

describe('watchContainer renamed predecessor skip (DR-147)', () => {
  test('skips the scan and the store write when the container is a superseded predecessor', async () => {
    const findNewVersion = vi.fn();
    const dependencies = {
      ...createDependencies(findNewVersion),
      isRenamedPredecessorOfReplacement: vi.fn().mockReturnValue(true),
    };

    const report = await watchContainer(createValidatedContainer(), dependencies as any);

    expect(report.changed).toBe(false);
    expect(report.superseded).toBe(true);
    expect(findNewVersion).not.toHaveBeenCalled();
    expect(dependencies.mapContainerToContainerReport).not.toHaveBeenCalled();
    expect(eventMocks.emitContainerReport).not.toHaveBeenCalled();
  });

  test('marks the report superseded when the replacement lands while the lookup is in flight', async () => {
    const dependencies = {
      ...createDependencies(vi.fn().mockResolvedValue({ tag: '1.3.0' })),
      isRenamedPredecessorOfReplacement: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
    };

    const report = await watchContainer(createValidatedContainer(), dependencies as any);

    expect(report.changed).toBe(false);
    expect(report.superseded).toBe(true);
    expect(dependencies.mapContainerToContainerReport).not.toHaveBeenCalled();
  });
});

describe('watchContainer channel digest history (COMM-558-HISTORY)', () => {
  test('records the settled scan result before the report is mapped', async () => {
    const callOrder: string[] = [];
    channelObserverMocks.applyChannelMaturity.mockImplementation(() => {
      callOrder.push('observe');
    });
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.3.0' }));
    dependencies.mapContainerToContainerReport.mockImplementation((container) => {
      callOrder.push('report');
      return { container, changed: false };
    });
    const container = createValidatedContainer();

    await watchContainer(container, dependencies);

    expect(callOrder).toEqual(['observe', 'report']);
    expect(channelObserverMocks.applyChannelMaturity).toHaveBeenCalledWith(container, {
      probeManifest: undefined,
    });
  });

  test('a history failure is logged and never fails the scan', async () => {
    channelObserverMocks.applyChannelMaturity.mockImplementation(() => {
      throw new Error('database is locked');
    });
    const warn = vi.fn();
    const dependencies = createDependencies(vi.fn().mockResolvedValue({ tag: '1.3.0' }));
    dependencies.log.child.mockReturnValue({ error: vi.fn(), warn, debug: vi.fn() });

    const report = await watchContainer(createValidatedContainer(), dependencies);

    expect(report.container.result).toEqual({ tag: '1.3.0' });
    expect(warn).toHaveBeenCalledWith(
      'Unable to record channel digest history (database is locked)',
    );
    expect(eventMocks.emitContainerReport).toHaveBeenCalledTimes(1);
  });

  test('lets a lag container ask the registry whether a target manifest is still served', async () => {
    const probeChannelManifest = vi.fn().mockResolvedValue(true);
    const dependencies = {
      ...createDependencies(vi.fn().mockResolvedValue({ tag: '1.3.0' })),
      probeChannelManifest,
    };
    const container = createValidatedContainer();

    await watchContainer(container, dependencies);

    const { probeManifest } = channelObserverMocks.applyChannelMaturity.mock.calls[0][1];
    await expect(probeManifest('sha256:target')).resolves.toBe(true);
    expect(probeChannelManifest).toHaveBeenCalledWith(container, 'sha256:target');
  });

  test('records nothing when this cycle failed to look the container up', async () => {
    const dependencies = createDependencies(vi.fn().mockRejectedValue(new Error('registry down')));

    await watchContainer(createValidatedContainer(), dependencies);

    expect(channelObserverMocks.applyChannelMaturity).not.toHaveBeenCalled();
  });

  test('does not record for a stale scan', async () => {
    const dependencies = {
      ...createDependencies(vi.fn().mockResolvedValue({ tag: '1.3.0' })),
      isScanStale: vi.fn().mockReturnValue(true),
    };

    await watchContainer(createValidatedContainer(), dependencies);

    expect(channelObserverMocks.applyChannelMaturity).not.toHaveBeenCalled();
  });
});
