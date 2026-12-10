import type { Container } from '../../../model/container.js';
import { enrichContainerWithReleaseNotes } from './release-notes-enrichment.js';

const mockResolveSourceRepoForContainer = vi.hoisted(() => vi.fn());
const mockGetReleaseNotesForTag = vi.hoisted(() => vi.fn());
const mockToContainerReleaseNotes = vi.hoisted(() =>
  vi.fn((notes: { title: string }) => ({ wrapped: notes.title })),
);

vi.mock('../../../release-notes/index.js', () => ({
  resolveSourceRepoForContainer: (...args: unknown[]) => mockResolveSourceRepoForContainer(...args),
  getReleaseNotesForTag: (...args: unknown[]) => mockGetReleaseNotesForTag(...args),
  toContainerReleaseNotes: (...args: unknown[]) =>
    mockToContainerReleaseNotes(...(args as [{ title: string }])),
}));

function notesFor(tag: string) {
  return { title: `notes ${tag}`, body: tag, url: 'https://example.test', provider: 'github' };
}

function containerWith(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    image: { tag: { value: '1.0.0' } },
    updateAvailable: true,
    result: { tag: '2.0.0' },
    ...overrides,
  } as unknown as Container;
}

describe('release-notes-enrichment mutant coverage', () => {
  const log = { debug: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveSourceRepoForContainer.mockResolvedValue(undefined);
    mockGetReleaseNotesForTag.mockImplementation(async (_container, tag) =>
      tag === undefined ? undefined : notesFor(String(tag)),
    );
  });

  test('looks up current and new notes by their tags and attaches both', async () => {
    const container = containerWith();
    await enrichContainerWithReleaseNotes(container, log, { l: 'v' });
    expect(mockGetReleaseNotesForTag.mock.calls.map((call) => call.slice(1))).toStrictEqual([
      ['1.0.0', { l: 'v' }],
      ['2.0.0', { l: 'v' }],
    ]);
    expect((container as any).currentReleaseNotes).toStrictEqual({ wrapped: 'notes 1.0.0' });
    expect((container.result as any).releaseNotes).toStrictEqual({ wrapped: 'notes 2.0.0' });
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('a container with no image looks notes up with an undefined tag and does not log', async () => {
    const container = containerWith({ image: undefined, updateAvailable: false });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledWith(container, undefined, undefined);
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('an image with no tag looks notes up with an undefined tag and does not log', async () => {
    const container = containerWith({ image: {}, updateAvailable: false });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledWith(container, undefined, undefined);
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('a container with no result is enriched with current notes only and does not log', async () => {
    const container = containerWith({ result: undefined });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(1);
    expect((container as any).currentReleaseNotes).toStrictEqual({ wrapped: 'notes 1.0.0' });
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('sets nothing when no current notes exist', async () => {
    mockGetReleaseNotesForTag.mockResolvedValue(undefined);
    const container = containerWith();
    await enrichContainerWithReleaseNotes(container, log);
    expect((container as any).currentReleaseNotes).toBeUndefined();
    expect((container.result as any).releaseNotes).toBeUndefined();
    expect(mockToContainerReleaseNotes).not.toHaveBeenCalled();
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('when the update has the same tag it reuses the current notes without a second lookup', async () => {
    const container = containerWith({ result: { tag: '1.0.0' } });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(1);
    expect((container.result as any).releaseNotes).toStrictEqual({ wrapped: 'notes 1.0.0' });
  });

  test('when the update has the same tag and no current notes exist, no release notes are set', async () => {
    mockGetReleaseNotesForTag.mockResolvedValue(undefined);
    const container = containerWith({ result: { tag: '1.0.0' } });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(1);
    expect((container.result as any).releaseNotes).toBeUndefined();
    expect(mockToContainerReleaseNotes).not.toHaveBeenCalled();
  });

  test('a blank new tag equal to the current tag still gets its own lookup', async () => {
    for (const blank of ['', '   ']) {
      vi.clearAllMocks();
      mockResolveSourceRepoForContainer.mockResolvedValue(undefined);
      mockGetReleaseNotesForTag.mockImplementation(async (_c, tag) => notesFor(`[${String(tag)}]`));
      const container = containerWith({ image: { tag: { value: blank } }, result: { tag: blank } });
      await enrichContainerWithReleaseNotes(container, log);
      expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(2);
    }
  });

  test('a missing new tag still gets its own lookup when the current tag is also missing', async () => {
    const container = containerWith({ image: { tag: {} }, result: {} });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(2);
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('a different new tag gets its own lookup', async () => {
    const container = containerWith();
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(2);
    expect((container.result as any).releaseNotes).toStrictEqual({ wrapped: 'notes 2.0.0' });
  });

  test('sets no release notes when the new tag has none', async () => {
    mockGetReleaseNotesForTag.mockImplementation(async (_c, tag) =>
      tag === '1.0.0' ? notesFor('1.0.0') : undefined,
    );
    const container = containerWith();
    await enrichContainerWithReleaseNotes(container, log);
    expect((container.result as any).releaseNotes).toBeUndefined();
    expect(mockToContainerReleaseNotes).toHaveBeenCalledTimes(1);
  });

  test('skips the update lookup when no update is available', async () => {
    const container = containerWith({ updateAvailable: false });
    await enrichContainerWithReleaseNotes(container, log);
    expect(mockGetReleaseNotesForTag).toHaveBeenCalledTimes(1);
    expect((container.result as any).releaseNotes).toBeUndefined();
  });

  test('assigns the resolved source repo', async () => {
    mockResolveSourceRepoForContainer.mockResolvedValue({ sourceRepo: 'github.com/acme/web' });
    const container = containerWith();
    await enrichContainerWithReleaseNotes(container, log);
    expect((container as any).sourceRepo).toBe('github.com/acme/web');
  });

  test('logs a debug line and does not throw when a lookup fails', async () => {
    mockGetReleaseNotesForTag.mockRejectedValue(new Error('rate limited'));
    await expect(enrichContainerWithReleaseNotes(containerWith(), log)).resolves.toBeUndefined();
    expect(log.debug).toHaveBeenCalledWith('Unable to fetch release notes (rate limited)');
  });
});
