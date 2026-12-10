import {
  LAST_KNOWN_MAX_AGE_MS,
  LAST_KNOWN_MAX_ENTRY_CHARS,
  readLastKnown,
  saveLastKnown,
} from '@/utils/last-known';

const STORED_KEY = 'dd-last-known-v2:containers';

function dataOfLength(totalChars: number): string {
  const overhead = JSON.stringify({ savedAt: 1, data: '' }).length;
  return 'x'.repeat(totalChars - overhead);
}

describe('last-known mutants', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('expires entries after exactly 24 hours', () => {
    expect(LAST_KNOWN_MAX_AGE_MS).toBe(86_400_000);
    saveLastKnown('containers', ['a'], 1_000);

    expect(readLastKnown('containers', 1_000 + 86_400_000)?.data).toEqual(['a']);
    expect(readLastKnown('containers', 1_000 + 86_400_000 + 1)).toBeUndefined();
  });

  it('stores an entry of exactly the size limit and refuses one char more', () => {
    const exact = dataOfLength(LAST_KNOWN_MAX_ENTRY_CHARS);
    saveLastKnown('containers', exact, 1);
    expect(localStorage.getItem(STORED_KEY)).not.toBeNull();
    expect(localStorage.getItem(STORED_KEY)?.length).toBe(LAST_KNOWN_MAX_ENTRY_CHARS);

    saveLastKnown('containers', `${exact}x`, 1);
    expect(localStorage.getItem(STORED_KEY)).toBeNull();
  });

  it('does not touch storage for the key when nothing was saved', () => {
    const removeItem = vi.spyOn(localStorage, 'removeItem');

    expect(readLastKnown('containers')).toBeUndefined();

    expect(removeItem).not.toHaveBeenCalledWith(STORED_KEY);
  });
});
