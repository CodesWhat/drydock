import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import StarNudgeCard from '@/components/StarNudgeCard.vue';
import { STAR_NUDGE_STORAGE_KEY, useStarNudge } from '@/composables/useStarNudge';
import { mountWithPlugins } from '../helpers/mount';

describe('StarNudgeCard', () => {
  beforeEach(() => {
    localStorage.clear();
    useStarNudge().dismiss();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  function mountCard() {
    const wrapper = mountWithPlugins(StarNudgeCard);
    onTestFinished(() => wrapper.unmount());
    return wrapper;
  }

  it('renders nothing on load', () => {
    const wrapper = mountCard();
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
  });

  it('appears after the first observed success with a safe link', async () => {
    const wrapper = mountCard();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    const link = wrapper.find('a[data-test="star-nudge-star"]');
    expect(link.attributes('href')).toBe('https://github.com/CodesWhat/drydock');
    expect(link.attributes('target')).toBe('_blank');
    expect(link.attributes('rel')).toBe('noopener noreferrer');
    expect(link.text()).toBe('Star on GitHub');
  });

  it('Not now hides the card and it stays suppressed after a reload', async () => {
    const wrapper = mountCard();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    await wrapper.find('[data-test="star-nudge-not-now"]').trigger('click');
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
    expect(localStorage.getItem(STAR_NUDGE_STORAGE_KEY)).not.toBeNull();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
  });

  it('the X button hides the card', async () => {
    const wrapper = mountCard();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    await wrapper.find('button[aria-label="Dismiss"]').trigger('click');
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
  });

  it('starring hides the card and persists, with no fetch to GitHub', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const wrapper = mountCard();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    await wrapper.find('a[data-test="star-nudge-star"]').trigger('click');
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
    expect(localStorage.getItem(STAR_NUDGE_STORAGE_KEY)).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not appear when the flag is already set', async () => {
    localStorage.setItem(STAR_NUDGE_STORAGE_KEY, '1');
    const wrapper = mountCard();
    useStarNudge().showAfterUpdateSuccess();
    await nextTick();
    expect(wrapper.find('[data-test="star-nudge"]').exists()).toBe(false);
  });
});
