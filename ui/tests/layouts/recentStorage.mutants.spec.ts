import { loadRecentItems } from '@/layouts/recentStorage';

interface Item {
  id: string;
}

function isItem(value: unknown): value is Item {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).id === 'string'
  );
}

const legacyPayload = JSON.stringify([{ id: 'legacy' }]);

describe('recentStorage mutation guards', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not fall back to the legacy key when the primary value is not an array', () => {
    localStorage.setItem('primary', JSON.stringify({ id: 'x' }));
    localStorage.setItem('legacy', legacyPayload);

    expect(
      loadRecentItems({ key: 'primary', legacyKey: 'legacy', maxItems: 5, validate: isItem }),
    ).toEqual([]);
    expect(localStorage.getItem('legacy')).toBe(legacyPayload);
    expect(localStorage.getItem('primary')).toBe(JSON.stringify({ id: 'x' }));
  });

  it('does not fall back to the legacy key when the primary value is unparseable', () => {
    localStorage.setItem('primary', '{broken');
    localStorage.setItem('legacy', legacyPayload);

    expect(
      loadRecentItems({ key: 'primary', legacyKey: 'legacy', maxItems: 5, validate: isItem }),
    ).toEqual([]);
    expect(localStorage.getItem('legacy')).toBe(legacyPayload);
  });

  it('does not read any other key when no legacy key is configured', () => {
    localStorage.setItem('undefined', legacyPayload);

    expect(loadRecentItems({ key: 'primary', maxItems: 5, validate: isItem })).toEqual([]);
    expect(localStorage.getItem('undefined')).toBe(legacyPayload);
  });

  it('leaves storage alone when neither key exists', () => {
    const removeSpy = vi.spyOn(localStorage, 'removeItem');
    const setSpy = vi.spyOn(localStorage, 'setItem');

    expect(
      loadRecentItems({ key: 'primary', legacyKey: 'legacy', maxItems: 5, validate: isItem }),
    ).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('applies maxItems to migrated legacy items', () => {
    localStorage.setItem('legacy', JSON.stringify([{ id: '1' }, { id: '2' }, { id: '3' }]));

    expect(
      loadRecentItems({ key: 'primary', legacyKey: 'legacy', maxItems: 2, validate: isItem }),
    ).toEqual([{ id: '1' }, { id: '2' }]);
    expect(localStorage.getItem('primary')).toBe(JSON.stringify([{ id: '1' }, { id: '2' }]));
  });
});
