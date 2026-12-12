import * as event from '../../../event/index.js';
import { createContainerFixture } from '../../../test/helpers.js';
import {
  MAX_PENDING_RELEASE_NOTES_LOOKUPS,
  mapContainerToContainerReport,
  RELEASE_NOTES_ENRICHMENT_BUDGET_MS,
  watchContainer,
} from './container-processing.js';
import { enrichContainerWithReleaseNotes } from './release-notes-enrichment.js';

const storeMocks = vi.hoisted(() => ({
  getContainer: vi.fn(),
  insertContainer: vi.fn((container: unknown) => container),
  updateContainerFields: vi.fn(),
  getPendingFreshStateAfterManualUpdateAt: vi.fn(),
  clearPendingFreshStateAfterManualUpdate: vi.fn(),
}));

vi.mock('../../../store/container.js', () => storeMocks);
vi.mock('../../../event/index.js', () => ({
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../maturity/gate-watch.js', () => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));
vi.mock('../../../maturity/channel-observer.js', () => ({
  applyChannelMaturity: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./release-notes-enrichment.js', () => ({
  enrichContainerWithReleaseNotes: vi.fn(),
}));

const notes = { title: 'v1.4.0', body: 'notes', url: 'https://x', publishedAt: '2026-01-01' };

// Lookups still pending at the end of a test are settled so the module-level
// reservation count starts at zero for the next one.
const outstanding: Array<() => void> = [];

function deps(overrides: Record<string, unknown> = {}) {
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return {
    logger,
    ensureLogger: vi.fn(),
    log: { child: vi.fn(() => logger) },
    findNewVersion: vi.fn().mockResolvedValue({ tag: '1.4.0' }),
    mapContainerToContainerReport: vi.fn((container) => ({ container, changed: false })),
    ...overrides,
  } as any;
}

function rawContainer(overrides: Record<string, unknown> = {}) {
  return { ...createContainerFixture({ result: { tag: '1.3.0' } }), ...overrides } as any;
}

function pendingEnrichment() {
  let finish!: (apply?: (draft: any) => void) => void;
  vi.mocked(enrichContainerWithReleaseNotes).mockImplementationOnce(
    (draft: any) =>
      new Promise<void>((resolve) => {
        finish = (apply) => {
          apply?.(draft);
          resolve();
        };
        outstanding.push(resolve);
      }),
  );
  return { finish: (apply?: (draft: any) => void) => finish(apply) };
}

async function overrun(container: any, dependencies: any) {
  const pending = pendingEnrichment();
  const watching = watchContainer(container, dependencies);
  await vi.advanceTimersByTimeAsync(RELEASE_NOTES_ENRICHMENT_BUDGET_MS);
  await watching;
  return pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(enrichContainerWithReleaseNotes).mockResolvedValue(undefined);
});

afterEach(async () => {
  outstanding.splice(0).forEach((resolve) => resolve());
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.mocked(enrichContainerWithReleaseNotes).mockReset();
  storeMocks.getContainer.mockReset();
  storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReset();
});

describe('watchContainer batch event default', () => {
  test('emits the single report only, unless a batch event is asked for', async () => {
    const report = await watchContainer(rawContainer(), deps());
    expect(event.emitContainerReport).toHaveBeenCalledWith(report);
    expect(event.emitContainerReports).not.toHaveBeenCalled();
  });

  test('emits a single-element batch when asked for', async () => {
    const report = await watchContainer(rawContainer(), deps({ emitBatchEvent: true }));
    expect(event.emitContainerReports).toHaveBeenCalledWith([report]);
  });
});

describe('watchContainer in-budget release notes leave untouched fields alone', () => {
  test('a no-op enrichment adds no keys to the container or its result', async () => {
    const container = rawContainer();
    const report = await watchContainer(container, deps());
    expect(Object.hasOwn(report.container, 'sourceRepo')).toBe(false);
    expect(Object.hasOwn(report.container, 'currentReleaseNotes')).toBe(false);
    expect(Object.hasOwn(report.container.result, 'releaseNotes')).toBe(false);
  });

  test('a container with no result is enriched without error and the draft carries no result', async () => {
    const seen: any[] = [];
    vi.mocked(enrichContainerWithReleaseNotes).mockImplementation(async (draft: any) => {
      seen.push(draft);
    });
    const dependencies = deps({ findNewVersion: vi.fn().mockResolvedValue(undefined) });
    const report = await watchContainer(rawContainer({ result: undefined }), dependencies);
    expect(seen).toHaveLength(1);
    expect(seen[0].result).toBeUndefined();
    expect(report.container.error).toBeUndefined();
  });

  test('hands the enrichment a copy of the result, not the live object', async () => {
    const seen: any[] = [];
    vi.mocked(enrichContainerWithReleaseNotes).mockImplementation(async (draft: any) => {
      seen.push(draft);
    });
    const report = await watchContainer(
      rawContainer(),
      deps({ findNewVersion: vi.fn().mockResolvedValue({ tag: '1.4.0', link: 'https://x' }) }),
    );
    expect(seen[0].result).toEqual({ tag: '1.4.0', link: 'https://x' });
    expect(seen[0].result).not.toBe(report.container.result);
  });

  test('applies each field the enrichment produced', async () => {
    vi.mocked(enrichContainerWithReleaseNotes).mockImplementation(async (draft: any) => {
      draft.sourceRepo = 'github.com/o/r';
      draft.currentReleaseNotes = notes;
      draft.result.releaseNotes = notes;
    });
    const report = await watchContainer(rawContainer(), deps());
    expect(report.container.sourceRepo).toBe('github.com/o/r');
    expect(report.container.currentReleaseNotes).toEqual(notes);
    expect(report.container.result.releaseNotes).toEqual(notes);
  });
});

describe('watchContainer failure bookkeeping', () => {
  test('a first failing cycle leaves no result key behind', async () => {
    const container = rawContainer({ result: undefined });
    delete container.result;
    const dependencies = deps({ findNewVersion: vi.fn().mockRejectedValue(new Error('boom')) });
    const report = await watchContainer(container, dependencies);
    expect(report.container.error).toEqual({ message: 'boom' });
    expect(Object.hasOwn(report.container, 'result')).toBe(false);
  });

  test('an error with no usable message is reported with the generic message', async () => {
    const dependencies = deps({ findNewVersion: vi.fn().mockRejectedValue({}) });
    const report = await watchContainer(rawContainer(), dependencies);
    expect(report.container.error).toEqual({ message: 'Unexpected container processing error' });
  });

  test('a processing error is logged as a warning with its message', async () => {
    const dependencies = deps({ findNewVersion: vi.fn().mockRejectedValue(new Error('boom')) });
    await watchContainer(rawContainer(), dependencies);
    expect(dependencies.logger.warn).toHaveBeenCalledWith('Error when processing (boom)');
  });

  test('a lookup error keeps the previous verdict as is when no digest was unresolved', async () => {
    const previous = { tag: 'version', indexDigest: 'sha256:index' };
    const container = rawContainer({ result: previous });
    const dependencies = deps({
      findNewVersion: vi.fn().mockResolvedValue({ tag: 'version', lookupError: 'registry down' }),
    });
    const report = await watchContainer(container, dependencies);
    expect(report.container.error).toEqual({ message: 'registry down' });
    expect(report.container.result).toBe(previous);
  });

  test('a lookup error keeps the previous verdict when the unresolved digest differs from it', async () => {
    const previous = { tag: 'version', digest: 'sha256:old', indexDigest: 'sha256:index' };
    const container = rawContainer({ result: previous });
    const dependencies = deps({
      findNewVersion: vi.fn().mockResolvedValue({
        tag: 'version',
        lookupError: 'registry down',
        unresolvedDigest: 'sha256:other',
      }),
    });
    const report = await watchContainer(container, dependencies);
    expect(report.container.result).toBe(previous);
  });

  test('a lookup error drops only the digest verdict that matches the unresolved digest', async () => {
    const previous = { tag: 'version', digest: 'sha256:same', indexDigest: 'sha256:index' };
    const container = rawContainer({ result: previous });
    const dependencies = deps({
      findNewVersion: vi.fn().mockResolvedValue({
        tag: 'version',
        lookupError: 'registry down',
        unresolvedDigest: 'sha256:same',
      }),
    });
    const report = await watchContainer(container, dependencies);
    expect(report.container.result).toEqual({ tag: 'version' });
  });
});

describe('watchContainer stored image reference', () => {
  const storedImageWithout = (missing: 'registry' | 'tag' | 'digest') => {
    const image: Record<string, unknown> = {
      registry: { url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'version' },
      digest: { value: 'sha256:abc' },
    };
    delete image[missing];
    return image;
  };

  test.each(['registry', 'tag', 'digest'] as const)(
    'a stored container whose image has no %s is compared without failing',
    async (missing) => {
      const container = rawContainer();
      const dependencies = deps({
        getStoredContainer: () => ({ id: container.id, image: storedImageWithout(missing) }),
      });
      const report = await watchContainer(container, dependencies);
      expect(report.superseded).toBeUndefined();
      expect(dependencies.mapContainerToContainerReport).toHaveBeenCalledTimes(1);
    },
  );

  test('a scan whose reference differs from an unchanged stored one is still persisted', async () => {
    const container = rawContainer();
    const stored = {
      id: container.id,
      image: { ...container.image, tag: { value: 'older-tag', semver: false } },
    };
    const dependencies = deps({ getStoredContainer: () => stored });
    const report = await watchContainer(container, dependencies);
    expect(report.superseded).toBeUndefined();
    expect(dependencies.mapContainerToContainerReport).toHaveBeenCalledTimes(1);
  });
});

describe('late release notes', () => {
  const lateNotes = (draft: any) => {
    draft.sourceRepo = 'github.com/o/r';
  };

  test('attach to a container that has no result at all', async () => {
    const container = rawContainer({ result: undefined });
    const dependencies = deps({ findNewVersion: vi.fn().mockResolvedValue(undefined) });
    const pending = await overrun(container, dependencies);
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: structuredClone(container.image),
    });
    pending.finish(lateNotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith(container.id, {
      sourceRepo: 'github.com/o/r',
    });
  });

  test('attach to a container that has no image at all', async () => {
    const container = rawContainer({ image: undefined });
    const pending = await overrun(container, deps());
    storeMocks.getContainer.mockReturnValue({ id: container.id, result: { tag: '1.4.0' } });
    pending.finish(lateNotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith(container.id, {
      sourceRepo: 'github.com/o/r',
    });
  });

  test('attach when the image has neither registry nor tag', async () => {
    const container = rawContainer({ image: { name: 'organization/image' } });
    const pending = await overrun(container, deps());
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: { name: 'organization/image' },
      result: { tag: '1.4.0' },
    });
    pending.finish(lateNotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith(container.id, {
      sourceRepo: 'github.com/o/r',
    });
  });

  test('attach when the stored image is an equal copy of the scanned one', async () => {
    const container = rawContainer();
    const pending = await overrun(container, deps());
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: structuredClone(container.image),
      result: { tag: '1.4.0' },
    });
    pending.finish((draft) => {
      draft.result.releaseNotes = notes;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith(container.id, {
      result: { tag: '1.4.0', releaseNotes: notes },
    });
  });

  test('are dropped when only the stored image tag moved on', async () => {
    const container = rawContainer();
    const pending = await overrun(container, deps());
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: { ...container.image, tag: { value: 'newer-tag', semver: false } },
      result: { tag: '1.4.0' },
    });
    pending.finish(lateNotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).not.toHaveBeenCalled();
  });

  test('are dropped when the stored image lost its tag', async () => {
    const container = rawContainer();
    const pending = await overrun(container, deps());
    const { tag: _tag, ...imageWithoutTag } = container.image;
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: imageWithoutTag,
      result: { tag: '1.4.0' },
    });
    pending.finish(lateNotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(storeMocks.updateContainerFields).not.toHaveBeenCalled();
  });

  test('survive a faster watch of the same container that ended first', async () => {
    let settleSlow!: () => void;
    vi.mocked(enrichContainerWithReleaseNotes).mockImplementation((draft: any) => {
      if (draft.name !== 'slow') {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        settleSlow = () => {
          draft.result.releaseNotes = notes;
          resolve();
        };
        outstanding.push(resolve);
      });
    });
    const fast = rawContainer({ id: 'shared', name: 'fast' });
    const slow = rawContainer({ id: 'shared', name: 'slow' });

    const watchingFast = watchContainer(fast, deps());
    const watchingSlow = watchContainer(slow, deps());
    await watchingFast;
    await vi.advanceTimersByTimeAsync(RELEASE_NOTES_ENRICHMENT_BUDGET_MS);
    await watchingSlow;

    storeMocks.getContainer.mockReturnValue({
      id: 'shared',
      image: structuredClone(slow.image),
      result: { tag: '1.4.0' },
    });
    settleSlow();
    await vi.advanceTimersByTimeAsync(0);

    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith('shared', {
      result: { tag: '1.4.0', releaseNotes: notes },
    });
  });
});

describe('mapContainerToContainerReport after a manual update', () => {
  const dependencies = () => {
    const { ensureLogger, log } = deps();
    return { ensureLogger, log };
  };
  const container = (updateAvailable: boolean) =>
    ({
      id: 'c1',
      name: 'demo',
      watcher: 'local',
      image: { name: 'organization/image' },
      result: { tag: '1.4.0' },
      updateAvailable,
    }) as any;

  test.each([true, false])(
    'persists the container untouched when no manual update cleared it (updateAvailable=%s)',
    (updateAvailable) => {
      storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(undefined);
      const input = container(updateAvailable);
      const report = mapContainerToContainerReport(input, dependencies(), 1000);
      expect(storeMocks.clearPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(storeMocks.insertContainer).toHaveBeenCalledWith(input);
      expect(report.container).toBe(input);
    },
  );

  test('settles the pending marker and keeps a container that has no update', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    const input = container(false);
    mapContainerToContainerReport(input, dependencies(), 1000);
    expect(storeMocks.clearPendingFreshStateAfterManualUpdate).toHaveBeenCalledWith(input);
    expect(storeMocks.insertContainer).toHaveBeenCalledWith(input);
  });

  test('suppresses an update found by a watch that started before the manual update finished', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    mapContainerToContainerReport(container(true), dependencies(), 4999);
    expect(storeMocks.clearPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
    const persisted = storeMocks.insertContainer.mock.calls[0][0] as any;
    expect(persisted.updateAvailable).toBe(false);
    expect(persisted.result).toBeUndefined();
  });

  test('suppresses an update from a watch that started at the very moment the update finished', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    mapContainerToContainerReport(container(true), dependencies(), 5000);
    expect(storeMocks.clearPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
    const persisted = storeMocks.insertContainer.mock.calls[0][0] as any;
    expect(persisted.updateAvailable).toBe(false);
  });

  test('keeps an update found by a watch that started after the manual update finished', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    const input = container(true);
    mapContainerToContainerReport(input, dependencies(), 5001);
    expect(storeMocks.clearPendingFreshStateAfterManualUpdate).toHaveBeenCalledWith(input);
    expect(storeMocks.insertContainer).toHaveBeenCalledWith(input);
  });

  test('keeps the update when the start time of the watch is unknown', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    const input = container(true);
    mapContainerToContainerReport(input, dependencies());
    expect(storeMocks.clearPendingFreshStateAfterManualUpdate).toHaveBeenCalledWith(input);
    expect(storeMocks.insertContainer).toHaveBeenCalledWith(input);
  });
});

describe('mapContainerToContainerReport change detection', () => {
  const { ensureLogger, log } = deps();
  const dependencies = { ensureLogger, log };
  const scanned = (updateAvailable: boolean) =>
    ({
      id: 'c1',
      name: 'demo',
      watcher: 'local',
      result: { tag: '1.4.0' },
      updateAvailable,
    }) as any;

  test.each([
    [true, true, true],
    [false, true, false],
    [false, false, true],
    [false, false, false],
  ])(
    'a stored container reports changed=%s only when its result changed (%s) and an update is available (%s)',
    (expected, resultChanged, updateAvailable) => {
      storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(undefined);
      const updated = { id: 'c1', stored: true };
      storeMocks.getContainer.mockReturnValue({ resultChanged: vi.fn(() => resultChanged) });
      storeMocks.updateContainerFields.mockReturnValue(updated);

      const report = mapContainerToContainerReport(scanned(updateAvailable), dependencies);

      expect(report).toEqual({ container: updated, changed: expected });
      expect(storeMocks.insertContainer).not.toHaveBeenCalled();
    },
  );

  test('writes only the fields a scan owns into a stored container', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(undefined);
    storeMocks.getContainer.mockReturnValue({ resultChanged: vi.fn(() => false) });
    const input = {
      ...scanned(true),
      image: { name: 'organization/image' },
      error: { message: 'x' },
      currentReleaseNotes: notes,
    };
    mapContainerToContainerReport(input, dependencies);
    expect(storeMocks.updateContainerFields).toHaveBeenCalledWith('c1', {
      result: input.result,
      image: input.image,
      error: input.error,
      currentReleaseNotes: notes,
    });
  });

  test('a container seen for the first time is inserted and reported as changed', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(undefined);
    storeMocks.getContainer.mockReturnValue(undefined);
    const input = scanned(false);
    const report = mapContainerToContainerReport(input, dependencies);
    expect(storeMocks.insertContainer).toHaveBeenCalledWith(input);
    expect(report).toEqual({ container: input, changed: true });
    expect(storeMocks.updateContainerFields).not.toHaveBeenCalled();
  });
});

describe('watch debug output', () => {
  test('logs the start of a watch', async () => {
    const dependencies = deps();
    await watchContainer(rawContainer(), dependencies);
    expect(dependencies.logger.debug).toHaveBeenCalledWith('Start watching');
  });

  test('a renamed predecessor is skipped up front without a lookup', async () => {
    const dependencies = deps({ isRenamedPredecessorOfReplacement: vi.fn(() => true) });
    const report = await watchContainer(rawContainer(), dependencies);
    expect(report).toMatchObject({ changed: false, superseded: true });
    expect(dependencies.findNewVersion).not.toHaveBeenCalled();
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Skipping the renamed predecessor of a replacement',
    );
  });

  test('a replacement stored while the lookups ran supersedes the container', async () => {
    const isRenamedPredecessorOfReplacement = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const dependencies = deps({ isRenamedPredecessorOfReplacement });
    const report = await watchContainer(rawContainer(), dependencies);
    expect(report).toMatchObject({ changed: false, superseded: true });
    expect(dependencies.findNewVersion).toHaveBeenCalledTimes(1);
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Skipping the renamed predecessor of a replacement',
    );
  });

  test('logs why a stale scan skips its side effects', async () => {
    const dependencies = deps({ isScanStale: () => true });
    await watchContainer(rawContainer(), dependencies);
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Skipping stale scan side effects — the watcher was deregistered while this container was being processed',
    );
  });

  test('logs when the release notes lookup overruns its budget', async () => {
    const dependencies = deps();
    await overrun(rawContainer(), dependencies);
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      `Release notes lookup exceeded ${RELEASE_NOTES_ENRICHMENT_BUDGET_MS}ms; persisting the result without notes`,
    );
  });

  test('logs when late release notes are attached to the stored container', async () => {
    const container = rawContainer();
    const dependencies = deps();
    const pending = await overrun(container, dependencies);
    storeMocks.getContainer.mockReturnValue({
      id: container.id,
      image: structuredClone(container.image),
      result: { tag: '1.4.0' },
    });
    pending.finish((draft) => {
      draft.sourceRepo = 'github.com/o/r';
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Attached release notes after the watch cycle persisted the result',
    );
  });

  test('logs and skips the lookup when too many are already pending', async () => {
    vi.mocked(enrichContainerWithReleaseNotes).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          outstanding.push(resolve);
        }),
    );
    const watches: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_PENDING_RELEASE_NOTES_LOOKUPS; i++) {
      watches.push(watchContainer(rawContainer({ id: `cap-${i}` }), deps()));
    }
    await vi.advanceTimersByTimeAsync(0);
    const dependencies = deps();
    await watchContainer(rawContainer({ id: 'cap-over' }), dependencies);
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Too many release notes lookups still pending; persisting the result without notes',
    );
    expect(enrichContainerWithReleaseNotes).toHaveBeenCalledTimes(
      MAX_PENDING_RELEASE_NOTES_LOOKUPS,
    );
    outstanding.splice(0).forEach((resolve) => resolve());
    await Promise.all(watches);
  });

  test('logs when a container is stored for the first time', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(undefined);
    storeMocks.getContainer.mockReturnValue(undefined);
    const dependencies = deps();
    mapContainerToContainerReport(
      { id: 'c1', name: 'demo', watcher: 'local', result: { tag: '1.4.0' } } as any,
      dependencies,
    );
    expect(dependencies.logger.debug).toHaveBeenCalledWith('Container watched for the first time');
  });

  test('logs a stale update detection that is suppressed after a manual update', () => {
    storeMocks.getPendingFreshStateAfterManualUpdateAt.mockReturnValue(5000);
    const dependencies = deps();
    mapContainerToContainerReport(
      {
        id: 'c1',
        name: 'demo',
        watcher: 'local',
        image: { name: 'organization/image' },
        result: { tag: '1.4.0' },
        updateAvailable: true,
      } as any,
      dependencies,
      1000,
    );
    expect(dependencies.logger.debug).toHaveBeenCalledWith(
      'Suppressing stale update detection from a watch that started before the manual update completed',
    );
  });
});
