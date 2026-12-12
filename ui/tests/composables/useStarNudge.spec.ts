import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAR_NUDGE_STORAGE_KEY, useStarNudge } from '@/composables/useStarNudge';

describe('useStarNudge', () => {
  beforeEach(() => {
    localStorage.clear();
    useStarNudge().dismiss();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('is hidden on load and records nothing', () => {
    expect(useStarNudge().visible.value).toBe(false);
    expect(localStorage.getItem(STAR_NUDGE_STORAGE_KEY)).toBeNull();
  });

  it('shows after the first success and records the flag immediately', () => {
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(true);
    expect(localStorage.getItem(STAR_NUDGE_STORAGE_KEY)).not.toBeNull();
  });

  it('never repeats after dismiss, even on later successes', () => {
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    nudge.dismiss();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(false);
  });

  it('stays hidden when the flag is already set (a reload)', () => {
    localStorage.setItem(STAR_NUDGE_STORAGE_KEY, '1');
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(false);
  });

  it('keeps showing on a repeat success while visible without rewriting', () => {
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(true);
  });

  it('fails closed when storage cannot be read', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(false);
  });

  it('fails closed when storage cannot be written', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    const nudge = useStarNudge();
    nudge.showAfterUpdateSuccess();
    expect(nudge.visible.value).toBe(false);
  });
});
