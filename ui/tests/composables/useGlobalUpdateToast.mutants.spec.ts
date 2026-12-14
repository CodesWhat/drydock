import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { i18n } from '@/boot/i18n';
import {
  UPDATE_TOAST_FALLBACK_DELAY_MS,
  useGlobalUpdateToast,
} from '@/composables/useGlobalUpdateToast';
import { type SseBusEvent, useEventStreamStore } from '@/stores/eventStream';
import { useToastStore } from '@/stores/toast';

const TTL_MS = 6 * 60 * 1000;
const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

const mounted: Array<ReturnType<typeof mount>> = [];

function mountGlobalToast() {
  const wrapper = mount(
    defineComponent({
      setup() {
        useGlobalUpdateToast();
        return {};
      },
      template: '<div />',
    }),
  );
  mounted.push(wrapper);
  // Count store writes rather than visible toasts: visible ones auto-dismiss during the long
  // advances the dedup-window tests need.
  const addSpy = vi.spyOn(useToastStore(), 'add');
  return {
    wrapper,
    toast: {
      count: () => addSpy.mock.calls.length,
      titles: () => addSpy.mock.calls.map(([input]) => input.title),
    },
  };
}

// Update lifecycle events arrive through the event stream store; container
// state events are still relayed as window CustomEvents.
function dispatch(event: string, detail?: unknown) {
  if ((STREAM_EVENTS as readonly string[]).includes(event)) {
    useEventStreamStore().publish(event as SseBusEvent, detail);
    return;
  }
  globalThis.dispatchEvent(new CustomEvent(event, { detail }));
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
}

const settle = () => advance(UPDATE_TOAST_FALLBACK_DELAY_MS);

const STREAM_EVENTS = ['update-applied', 'update-failed', 'batch-update-completed'] as const;

const WINDOW_EVENTS = [
  'dd:sse-container-added',
  'dd:sse-container-updated',
  'dd:sse-container-removed',
];

const LISTENED_EVENTS = [...STREAM_EVENTS, ...WINDOW_EVENTS];

describe('useGlobalUpdateToast mutation pins', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });

  afterEach(() => {
    // A failed assertion must not leave the module-level install flag set for the next test.
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
    vi.useRealTimers();
  });

  // Must stay first: the module-level install flag starts false and only the first mount in a
  // fresh module can observe its initial value.
  it('installs on the first call without logging a duplicate-install error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wrapper, toast } = mountGlobalToast();
    try {
      expect(errorSpy).not.toHaveBeenCalled();
      dispatch('update-applied', {
        containerName: 'nginx',
        operationId: 'op-first-install',
      });
      await settle();
      expect(toast.titles()).toEqual([t('containersView.toast.updated', { name: 'nginx' })]);
    } finally {
      wrapper.unmount();
      errorSpy.mockRestore();
    }
  });

  describe('event detail guards', () => {
    it.each(LISTENED_EVENTS)('%s ignores a missing, null or non-object detail', async (event) => {
      const { wrapper, toast } = mountGlobalToast();
      const onError = vi.fn((e: Event) => e.preventDefault());
      globalThis.addEventListener('error', onError);
      try {
        dispatch(event);
        dispatch(event, null);
        dispatch(event, 'a string detail');
        dispatch(event, 7);
        dispatch(event, true);
        await settle();
        expect(onError).not.toHaveBeenCalled();
        expect(toast.count()).toBe(0);
      } finally {
        globalThis.removeEventListener('error', onError);
        wrapper.unmount();
      }
    });
  });

  describe('empty-string fields are treated as absent', () => {
    it('uses the generic container name for an empty containerName on success', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', { containerName: '', operationId: 'op-empty-name' });
      await settle();
      expect(toast.titles()).toEqual([t('containersView.toast.updated', { name: 'container' })]);
      wrapper.unmount();
    });

    it('uses the generic container name for an empty containerName on failure', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-failed', { containerName: '', operationId: 'op-empty-fail' });
      await settle();
      expect(toast.titles()).toEqual([
        t('containersView.toast.updateFailed', { name: 'container' }),
      ]);
      wrapper.unmount();
    });

    it('does not collapse events with an empty operationId into one pending toast', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', { containerName: 'a', operationId: '' });
      dispatch('update-applied', { containerName: 'b', operationId: '' });
      await settle();
      expect(toast.titles()).toEqual([
        t('containersView.toast.updated', { name: 'a' }),
        t('containersView.toast.updated', { name: 'b' }),
      ]);
      wrapper.unmount();
    });

    it('treats an empty batchId as no batch for per-container toasts', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', { containerName: 'a', operationId: 'op-a', batchId: '' });
      dispatch('update-failed', { containerName: 'b', operationId: 'op-b', batchId: '' });
      await settle();
      expect(toast.count()).toBe(2);
      wrapper.unmount();
    });

    it('does not record an empty containerId in the container index', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: '',
        newContainerId: '',
        operationId: 'op-no-ids',
      });
      dispatch('dd:sse-container-updated', { id: '', name: '' });
      await nextTick();
      expect(toast.count()).toBe(0);
      await settle();
      expect(toast.count()).toBe(1);
      wrapper.unmount();
    });

    it('falls back to containerName when the settle event name is empty', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', { containerName: 'nginx', operationId: 'op-name-fb' });
      dispatch('dd:sse-container-updated', { name: '', containerName: 'nginx' });
      await nextTick();
      expect(toast.titles()).toEqual([t('containersView.toast.updated', { name: 'nginx' })]);
      wrapper.unmount();
    });
  });

  describe('dedup window', () => {
    it('keeps an operation deduplicated for the full six minutes and then releases it', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const detail = { containerName: 'nginx', operationId: 'op-ttl-exact' };

      dispatch('update-applied', detail);
      await advance(TTL_MS - 1);
      expect(toast.count()).toBe(1);

      dispatch('update-applied', detail);
      await advance(1);
      await settle();
      expect(toast.count()).toBe(1);

      dispatch('update-applied', detail);
      await settle();
      expect(toast.count()).toBe(2);
      wrapper.unmount();
    });

    it.each([
      ['update-failed', 'failed'],
      ['batch-update-completed', 'batch'],
    ])('%s releases a recorded %s entry after the same six minutes', async (event, _kind) => {
      const { wrapper, toast } = mountGlobalToast();
      const detail =
        event === 'batch-update-completed'
          ? { batchId: 'b-ttl', total: 1, succeeded: 1, failed: 0 }
          : { containerName: 'nginx', operationId: 'op-ttl-kind', error: 'x' };

      dispatch(event, detail);
      await advance(TTL_MS - 1);
      await settle();
      dispatch(event, detail);
      await settle();
      expect(toast.count()).toBe(2);
      wrapper.unmount();
    });
  });

  describe('dedup map size cap', () => {
    async function overflowAfterAnonymousEvent(
      event: string,
      identified: (i: number) => Record<string, unknown>,
      anonymous: Record<string, unknown>,
    ) {
      const { wrapper, toast } = mountGlobalToast();
      for (let i = 0; i < 499; i += 1) {
        dispatch(event, identified(i));
      }
      // An event with no id must not take a slot in the dedup map.
      dispatch(event, anonymous);
      dispatch(event, identified(499));
      await settle();
      const fired = toast.count();
      expect(fired).toBe(501);

      // The oldest recorded id is still inside the window, so a replay is dropped.
      dispatch(event, identified(0));
      await settle();
      expect(toast.count()).toBe(501);
      wrapper.unmount();
    }

    it('does not count an update-applied event without operationId toward the cap', async () => {
      await overflowAfterAnonymousEvent(
        'update-applied',
        (i) => ({ containerName: `c-${i}`, operationId: `op-${i}` }),
        { containerName: 'anon' },
      );
    });

    it('does not count an update-failed event without operationId toward the cap', async () => {
      await overflowAfterAnonymousEvent(
        'update-failed',
        (i) => ({ containerName: `c-${i}`, operationId: `op-${i}`, error: 'x' }),
        { containerName: 'anon', error: 'x' },
      );
    });

    it('does not count a batch event without batchId toward the cap', async () => {
      await overflowAfterAnonymousEvent(
        'batch-update-completed',
        (i) => ({ batchId: `b-${i}`, total: 1, succeeded: 1, failed: 0 }),
        { total: 1, succeeded: 1, failed: 0 },
      );
    });
  });

  describe('pending toast index', () => {
    it('settles every pending toast sharing a container id on one event', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'one',
        operationId: 'op-1',
      });
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'two',
        operationId: 'op-2',
      });
      await nextTick();
      expect(toast.count()).toBe(0);

      dispatch('dd:sse-container-updated', { id: 'c1' });
      await nextTick();
      expect(toast.titles()).toEqual([
        t('containersView.toast.updated', { name: 'one' }),
        t('containersView.toast.updated', { name: 'two' }),
      ]);
      wrapper.unmount();
    });

    it('keeps the shared bucket when one of its pending toasts fires from the fallback timer', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'one',
        operationId: 'op-1',
      });
      await advance(2000);
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'two',
        operationId: 'op-2',
      });
      await advance(UPDATE_TOAST_FALLBACK_DELAY_MS - 2000);
      expect(toast.titles()).toEqual([t('containersView.toast.updated', { name: 'one' })]);

      dispatch('dd:sse-container-updated', { id: 'c1' });
      await nextTick();
      expect(toast.titles()).toEqual([
        t('containersView.toast.updated', { name: 'one' }),
        t('containersView.toast.updated', { name: 'two' }),
      ]);
      wrapper.unmount();
    });

    it('drops a container from the index once its pending toast has fired', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'old-container',
        newContainerId: 'old-new-container',
        containerName: 'one',
        operationId: 'op-reused',
      });
      await settle();
      expect(toast.count()).toBe(1);

      // Let the dedup entry expire, then reuse the operation id for a different container.
      await advance(TTL_MS);
      dispatch('update-applied', {
        containerId: 'other-container',
        containerName: 'two',
        operationId: 'op-reused',
      });
      await nextTick();

      dispatch('dd:sse-container-updated', { id: 'old-container' });
      dispatch('dd:sse-container-updated', { id: 'old-new-container' });
      await nextTick();
      expect(toast.count()).toBe(1);

      dispatch('dd:sse-container-updated', { id: 'other-container' });
      await nextTick();
      expect(toast.count()).toBe(2);
      wrapper.unmount();
    });

    it('drops a container from the index once its pending toast was settled by name', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'c-by-name',
        containerName: 'nginx',
        operationId: 'op-by-name',
      });
      dispatch('dd:sse-container-updated', { name: 'nginx' });
      await nextTick();
      expect(toast.count()).toBe(1);

      await advance(TTL_MS);
      dispatch('update-applied', {
        containerId: 'someone-else',
        containerName: 'redis',
        operationId: 'op-by-name',
      });
      dispatch('dd:sse-container-updated', { id: 'c-by-name' });
      await nextTick();
      expect(toast.count()).toBe(1);
      wrapper.unmount();
    });

    it('also settles name-only pending toasts after an id match when the event carries a name', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'nginx',
        operationId: 'op-with-id',
      });
      dispatch('update-applied', { containerName: 'nginx', operationId: 'op-name-only' });
      dispatch('dd:sse-container-updated', { id: 'c1', name: 'nginx' });
      await nextTick();
      expect(toast.count()).toBe(2);
      wrapper.unmount();
    });

    it('only holds back settlement for container-removed events that expect a replacement', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'nginx',
        operationId: 'op-flag',
      });
      dispatch('dd:sse-container-updated', { id: 'c1', replacementExpected: true });
      await nextTick();
      expect(toast.count()).toBe(1);
      wrapper.unmount();
    });

    it('does not settle an unnamed pending toast on an unrelated id-only event', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('update-applied', { operationId: 'op-unnamed' });
      dispatch('dd:sse-container-updated', { id: 'unrelated' });
      await nextTick();
      expect(toast.count()).toBe(0);
      await settle();
      expect(toast.count()).toBe(1);
      wrapper.unmount();
    });
  });

  describe('batch counts', () => {
    it('treats a non-numeric total as zero', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('batch-update-completed', {
        batchId: 'b-total',
        total: '10',
        succeeded: 3,
        failed: 2,
      });
      expect(toast.titles()).toEqual([
        t('containersView.toast.batchPartialNoGroup', { succeeded: 3, total: 0, failed: 2 }),
      ]);
      wrapper.unmount();
    });

    it('treats a non-numeric succeeded as zero', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('batch-update-completed', {
        batchId: 'b-succeeded',
        total: 5,
        succeeded: '3',
        failed: 2,
      });
      expect(toast.titles()).toEqual([t('containersView.toast.batchFailedNoGroup', { count: 2 })]);
      wrapper.unmount();
    });

    it('treats a non-numeric failed as zero', async () => {
      const { wrapper, toast } = mountGlobalToast();
      dispatch('batch-update-completed', {
        batchId: 'b-failed',
        total: 5,
        succeeded: 3,
        failed: '2',
      });
      expect(toast.titles()).toEqual([t('containersView.toast.batchUpdatedNoGroup', { count: 3 })]);
      wrapper.unmount();
    });
  });

  describe('disposal', () => {
    it('removes exactly the window listeners it added, one per event', () => {
      const addSpy = vi.spyOn(globalThis, 'addEventListener');
      const removeSpy = vi.spyOn(globalThis, 'removeEventListener');
      try {
        const { wrapper } = mountGlobalToast();
        const added = addSpy.mock.calls.filter(([name]) => WINDOW_EVENTS.includes(name));
        expect(added.map(([name]) => name)).toEqual(WINDOW_EVENTS);

        wrapper.unmount();
        const removed = removeSpy.mock.calls.filter(([name]) => WINDOW_EVENTS.includes(name));
        expect(removed).toEqual(added.map(([name, handler]) => [name, handler]));
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
      }
    });

    it('does not listen for the update lifecycle on the window', () => {
      const addSpy = vi.spyOn(globalThis, 'addEventListener');
      try {
        const { wrapper } = mountGlobalToast();
        const names = addSpy.mock.calls.map(([name]) => name);
        expect(names).not.toContain('dd:sse-update-applied');
        expect(names).not.toContain('dd:sse-update-failed');
        expect(names).not.toContain('dd:sse-batch-update-completed');
        wrapper.unmount();
      } finally {
        addSpy.mockRestore();
      }
    });

    it('unsubscribes from the event stream on unmount', async () => {
      const { wrapper, toast } = mountGlobalToast();
      wrapper.unmount();

      for (const event of STREAM_EVENTS) {
        dispatch(event, { containerName: 'late', operationId: 'op-late', batchId: 'b-late' });
      }
      await settle();

      expect(toast.count()).toBe(0);
    });

    it('clears every pending and dedup timer on unmount', async () => {
      const baseline = vi.getTimerCount();
      const { wrapper } = mountGlobalToast();
      dispatch('update-applied', { containerName: 'a', operationId: 'op-a' });
      dispatch('update-failed', { containerName: 'b', operationId: 'op-b' });
      dispatch('batch-update-completed', { batchId: 'b-1', total: 1, succeeded: 1 });
      expect(vi.getTimerCount()).toBe(baseline + 6);

      const beforeUnmount = vi.getTimerCount();
      wrapper.unmount();
      // The composable owns three dedup timers and two pending fallbacks; the batch toast that
      // already fired keeps its own dismissal timer in the store.
      expect(vi.getTimerCount()).toBe(beforeUnmount - 5);
    });
  });
});
