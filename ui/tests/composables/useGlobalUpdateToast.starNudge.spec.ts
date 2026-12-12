import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import {
  UPDATE_TOAST_FALLBACK_DELAY_MS,
  useGlobalUpdateToast,
} from '@/composables/useGlobalUpdateToast';
import { useStarNudge } from '@/composables/useStarNudge';

function dispatch(event: string, detail: Record<string, unknown>) {
  globalThis.dispatchEvent(new CustomEvent(event, { detail }));
}

describe('useGlobalUpdateToast star nudge', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    useStarNudge().dismiss();
    vi.useFakeTimers();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const wrapper = mount(
      defineComponent({
        setup() {
          useGlobalUpdateToast();
          return {};
        },
        template: '<div />',
      }),
    );
    onTestFinished(() => wrapper.unmount());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('is not shown before any update is observed', () => {
    expect(useStarNudge().visible.value).toBe(false);
  });

  it('shows after the first successful update, not after a failure', async () => {
    dispatch('dd:sse-update-failed', { containerName: 'a', operationId: 'f1' });
    await vi.advanceTimersByTimeAsync(UPDATE_TOAST_FALLBACK_DELAY_MS);
    expect(useStarNudge().visible.value).toBe(false);

    dispatch('dd:sse-update-applied', { containerName: 'a', operationId: 'o1' });
    expect(useStarNudge().visible.value).toBe(false);
    await vi.advanceTimersByTimeAsync(UPDATE_TOAST_FALLBACK_DELAY_MS);
    expect(useStarNudge().visible.value).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('shows after a fully successful batch', async () => {
    dispatch('dd:sse-batch-update-completed', { batchId: 'b1', total: 2, succeeded: 2, failed: 0 });
    expect(useStarNudge().visible.value).toBe(true);
  });

  it('does not show for a failed or partial batch, or an empty one', () => {
    dispatch('dd:sse-batch-update-completed', { batchId: 'b2', total: 2, succeeded: 1, failed: 1 });
    dispatch('dd:sse-batch-update-completed', { batchId: 'b3', total: 0, succeeded: 0, failed: 0 });
    expect(useStarNudge().visible.value).toBe(false);
  });
});
