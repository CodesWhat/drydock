import { computed, nextTick, ref } from 'vue';
import { useLogSearch } from '@/composables/useLogSearch';

type SearchEntry = { id: number; timestamp: string; plainLine: string };

function entry(id: number, plainLine: string): SearchEntry {
  return { id, timestamp: '2026-03-15T00:00:00Z', plainLine };
}

function setup(
  initial: SearchEntry[],
  extra: {
    lineElements?: Map<number, HTMLElement>;
    scrollToEntry?: (id: number) => void;
    t?: (key: string) => string;
  } = {},
) {
  const entries = ref<SearchEntry[]>(initial);
  const search = useLogSearch({
    visibleEntries: computed(() => entries.value),
    lineElements: extra.lineElements ?? new Map(),
    searchTextForEntry: (e) => e.plainLine,
    scrollToEntry: extra.scrollToEntry,
    t: extra.t,
  });
  return { entries, search };
}

const four = () => [entry(1, 'a1'), entry(2, 'a2'), entry(3, 'a3'), entry(4, 'a4')];

describe('useLogSearch mutants', () => {
  it('starts with an empty query and no matches', () => {
    const { search } = setup(four());
    expect(search.searchQuery.value).toBe('');
    expect(search.regexSearch.value).toBe(false);
    expect(search.currentMatchEntryId.value).toBeNull();
    expect(search.matchLabel.value).toBe('0 / 0');
  });

  it('matches case-insensitively in plain and regex mode', () => {
    const { search } = setup([entry(1, 'Error here'), entry(2, 'fine')]);
    search.searchQuery.value = 'ERROR';
    expect(search.matchedEntryIds.value).toEqual([1]);
    expect(search.searchPattern.value?.flags).toBe('i');
    search.regexSearch.value = true;
    search.searchQuery.value = 'ERR.R';
    expect(search.matchedEntryIds.value).toEqual([1]);
  });

  it('falls back to the first match when the index is out of range', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    search.currentMatchIndex.value = 4;
    expect(search.currentMatchEntryId.value).toBe(1);
    search.currentMatchIndex.value = -1;
    expect(search.currentMatchEntryId.value).toBe(1);
    search.currentMatchIndex.value = 3;
    expect(search.currentMatchEntryId.value).toBe(4);
    search.currentMatchIndex.value = 0;
    expect(search.currentMatchEntryId.value).toBe(1);
  });

  it('reports the 1-based label for the current index', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    search.currentMatchIndex.value = 2;
    expect(search.matchLabel.value).toBe('3 / 4');
  });

  it('moves forward with next and wraps past the last match', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    search.jumpToMatch('next');
    expect(search.currentMatchIndex.value).toBe(1);
    search.jumpToMatch('next');
    search.jumpToMatch('next');
    expect(search.currentMatchIndex.value).toBe(3);
    search.jumpToMatch('next');
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it('moves backward with prev and wraps before the first match', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    search.jumpToMatch('prev');
    expect(search.currentMatchIndex.value).toBe(3);
    search.jumpToMatch('prev');
    expect(search.currentMatchIndex.value).toBe(2);
  });

  it('does nothing when jumping without matches', () => {
    const scrollToEntry = vi.fn();
    const { search } = setup(four(), { scrollToEntry });
    search.searchQuery.value = 'zzz';
    search.jumpToMatch('next');
    search.jumpToMatch('prev');
    expect(search.currentMatchIndex.value).toBe(0);
    expect(scrollToEntry).not.toHaveBeenCalled();
  });

  it('scrolls the target element into view centered', () => {
    const scrollIntoView = vi.fn();
    const scrollToEntry = vi.fn();
    const lineElements = new Map<number, HTMLElement>([
      [2, { scrollIntoView } as unknown as HTMLElement],
    ]);
    const { search } = setup(four(), { lineElements, scrollToEntry });
    search.searchQuery.value = 'a';
    search.jumpToMatch('next');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    expect(scrollToEntry).not.toHaveBeenCalled();
  });

  it('falls back to scrollToEntry when the element has no scrollIntoView', () => {
    const scrollToEntry = vi.fn();
    const lineElements = new Map<number, HTMLElement>([[2, {} as unknown as HTMLElement]]);
    const { search } = setup(four(), { lineElements, scrollToEntry });
    search.searchQuery.value = 'a';
    expect(() => search.jumpToMatch('next')).not.toThrow();
    expect(scrollToEntry).toHaveBeenCalledWith(2);
  });

  it('falls back to scrollToEntry when no element is registered', () => {
    const scrollToEntry = vi.fn();
    const { search } = setup(four(), { scrollToEntry });
    search.searchQuery.value = 'a';
    search.jumpToMatch('next');
    expect(scrollToEntry).toHaveBeenCalledWith(2);
  });

  it('tolerates a missing scrollToEntry', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    expect(() => search.jumpToMatch('next')).not.toThrow();
  });

  it('identifies only the current match', () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    search.currentMatchIndex.value = 1;
    expect(search.isCurrentMatch(2)).toBe(true);
    expect(search.isCurrentMatch(1)).toBe(false);
    expect(search.isMatchedEntry(1)).toBe(true);
    expect(search.isMatchedEntry(99)).toBe(false);
  });

  it('resets the index when the pattern changes but matches stay in range', async () => {
    const { search } = setup(four());
    search.searchQuery.value = 'a';
    await nextTick();
    search.currentMatchIndex.value = 2;
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(2);
    search.searchQuery.value = 'A';
    await nextTick();
    expect(search.matchedEntryIds.value).toHaveLength(4);
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it('keeps the index while matches stay in range after entries change', async () => {
    const { entries, search } = setup(four());
    search.searchQuery.value = 'a';
    await nextTick();
    search.currentMatchIndex.value = 1;
    entries.value = [...four(), entry(5, 'a5')];
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(1);
  });

  it('resets the index when entries shrink to exactly the index', async () => {
    const { entries, search } = setup(four());
    search.searchQuery.value = 'a';
    await nextTick();
    search.currentMatchIndex.value = 2;
    entries.value = [entry(1, 'a1'), entry(2, 'a2')];
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it('resets the index when entries change to no matches', async () => {
    const { entries, search } = setup(four());
    search.searchQuery.value = 'a';
    await nextTick();
    search.currentMatchIndex.value = 2;
    entries.value = [entry(9, 'zzz')];
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it('sets the invalid-regex error with and without a translator, and clears it', () => {
    const t = vi.fn((key: string) => `t:${key}`);
    const withT = setup(four(), { t });
    withT.search.regexSearch.value = true;
    withT.search.searchQuery.value = '(';
    expect(withT.search.searchPattern.value).toBeNull();
    expect(withT.search.searchError.value).toBe('t:containerComponents.logViewer.invalidRegex');

    const noT = setup(four());
    noT.search.regexSearch.value = true;
    noT.search.searchQuery.value = '(';
    expect(noT.search.searchPattern.value).toBeNull();
    expect(noT.search.searchError.value).toBe('Invalid regular expression');
    noT.search.searchQuery.value = 'a';
    expect(noT.search.searchPattern.value).not.toBeNull();
    expect(noT.search.searchError.value).toBeNull();
    noT.search.searchQuery.value = '';
    expect(noT.search.searchError.value).toBeNull();
  });

  it('escapes regex metacharacters in plain mode and uses the default search text', () => {
    const entries = ref([
      { id: 1, timestamp: 'TS-1', plainLine: 'a+b' },
      { id: 2, timestamp: 'TS-2', plainLine: 'aab' },
    ]);
    const search = useLogSearch({ visibleEntries: entries, lineElements: new Map() });
    search.searchQuery.value = 'a+b';
    expect(search.matchedEntryIds.value).toEqual([1]);
    search.searchQuery.value = 'ts-2 aab';
    expect(search.matchedEntryIds.value).toEqual([2]);
  });
});
