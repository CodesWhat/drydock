import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { i18n } from '@/boot/i18n';
import {
  UPDATE_TOAST_FALLBACK_DELAY_MS,
  useGlobalUpdateToast,
} from '@/composables/useGlobalUpdateToast';
import { useToast } from '@/composables/useToast';
import { type SseBusEvent, useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';
import { useToastStore } from '@/stores/toast';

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
  return { wrapper, toast: useToast() };
}

const EVENT_STREAM_EVENTS = new Set<string>([
  'update-applied',
  'update-failed',
  'batch-update-completed',
]);

// Update lifecycle events arrive through the event stream store; container
// state events are still relayed as window CustomEvents.
function dispatch(event: string, detail: Record<string, unknown>) {
  if (EVENT_STREAM_EVENTS.has(event)) {
    useEventStreamStore().publish(event as SseBusEvent, detail);
    return;
  }
  globalThis.dispatchEvent(new CustomEvent(event, { detail }));
}

async function settle() {
  // Advance past the fallback safety timer so the toast fires even when no
  // container-state event is dispatched in the test.
  await vi.advanceTimersByTimeAsync(UPDATE_TOAST_FALLBACK_DELAY_MS);
  await nextTick();
}

describe('useGlobalUpdateToast', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    i18n.global.locale.value = 'en';
  });

  it.each(['fr', 'ar'] as const)('renders the canonical rollback reason in %s', async (locale) => {
    i18n.global.locale.value = locale;
    const { wrapper, toast } = mountGlobalToast();
    try {
      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-localized',
        rollbackReason: 'health-gate-failed',
        batchId: null,
      });
      await settle();
      expect(toast.toasts.value.at(-1)?.title).toBe(
        i18n.global.t('containersView.toast.rolledBackWithReason', {
          name: 'nginx',
          reason: i18n.global.t('containerComponents.backups.operationValues.health-gate-failed'),
        }),
      );
    } finally {
      wrapper.unmount();
    }
  });

  describe('same operation, both terminal events', () => {
    it('shows only the failure when update-failed arrives after update-applied', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', { containerName: 'nginx', operationId: 'op-both-1' });
      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-both-1',
        error: 'boom',
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');

      wrapper.unmount();
    });

    it('never lets a stale update-applied replace a pending failure', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-both-2',
        error: 'boom',
      });
      dispatch('update-applied', { containerName: 'nginx', operationId: 'op-both-2' });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');

      wrapper.unmount();
    });
  });

  describe('update-applied', () => {
    it('fires success toast after settle delay', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'c1',
        containerName: 'nginx',
        operationId: 'op-1',
        batchId: null,
      });
      await nextTick();
      expect(toast.toasts.value).toHaveLength(before);

      await settle();
      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0]).toMatchObject({ tone: 'success', title: 'Updated: nginx' });

      wrapper.unmount();
    });

    it('fires success toast even when operationId is missing', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', { containerName: 'nginx', batchId: null });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0]).toMatchObject({ tone: 'success', title: 'Updated: nginx' });

      wrapper.unmount();
    });

    it('fires success toast when operationId is empty string', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerName: 'nginx',
        operationId: '',
        batchId: null,
      });
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('falls back to "container" name when containerName is missing', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', { operationId: 'op-fallback', batchId: null });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].title).toBe('Updated: container');

      wrapper.unmount();
    });

    it('suppresses per-container toast when batchId is non-null', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerName: 'nginx',
        operationId: 'op-batch',
        batchId: 'batch-1',
      });
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });

    it('deduplicates by operationId across replays', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      const detail = {
        containerName: 'nginx',
        operationId: 'op-dedup',
        batchId: null,
      };
      dispatch('update-applied', detail);
      dispatch('update-applied', detail);
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('does not deduplicate when operationId is missing', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', { containerName: 'nginx', batchId: null });
      dispatch('update-applied', { containerName: 'redis', batchId: null });
      await settle();

      const titles = toast.toasts.value.slice(before).map((t) => t.title);
      expect(titles).toEqual(['Updated: nginx', 'Updated: redis']);

      wrapper.unmount();
    });

    it('allows the same operationId to fire again after the dedup TTL expires', async () => {
      const { wrapper } = mountGlobalToast();
      const store = useToastStore();
      const addSpy = vi.spyOn(store, 'add');
      const detail = {
        containerName: 'nginx',
        operationId: 'op-ttl',
        batchId: null,
      };

      dispatch('update-applied', detail);
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Advance past the 6-minute completed-operation TTL so the dedup entry is cleared.
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

      dispatch('update-applied', detail);
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(2);

      addSpy.mockRestore();
      wrapper.unmount();
    });

    it('still deduplicates an SSE replay replayed at the old 5-minute boundary (TTL is 6 minutes)', async () => {
      // Regression guard: the TTL was bumped from 5 min to 6 min to prevent a
      // reconnect at the boundary from replaying an event whose dedup entry just
      // expired. This test confirms that at exactly 5 min the entry is still live.
      const { wrapper } = mountGlobalToast();
      const store = useToastStore();
      const addSpy = vi.spyOn(store, 'add');
      const detail = {
        containerName: 'nginx',
        operationId: 'op-ttl-boundary',
        batchId: null,
      };

      dispatch('update-applied', detail);
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Advance to exactly 5 minutes — entry must still be in the dedup map.
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      dispatch('update-applied', detail);
      await settle();
      // Should still be deduplicated — only one call total.
      expect(addSpy).toHaveBeenCalledTimes(1);

      addSpy.mockRestore();
      wrapper.unmount();
    });

    it('ignores events with no detail', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      useEventStreamStore().publish('update-applied');
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });

    it('fires immediately on a matching container-state event without waiting for fallback', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-settle-id',
        containerId: 'c-settle-1',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();
      // Toast not yet fired — waiting for the row-settle event.
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      // Container-updated event for the same container id arrives → toast fires.
      dispatch('dd:sse-container-updated', { id: 'c-settle-1', name: 'nginx' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);
      expect(toast.toasts.value.slice(before)[0]).toMatchObject({
        tone: 'success',
        title: 'Updated: nginx',
      });

      wrapper.unmount();
    });

    it('matches a settle event by newContainerId when the container is recreated', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-recreate',
        containerId: 'c-old',
        newContainerId: 'c-new',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-added', { id: 'c-new', name: 'nginx' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('does not settle on container-removed when replacementExpected is true (waits for the new container)', async () => {
      // Reproduces the #421 status gap: local-Docker recreate emits a
      // container-removed(replacementExpected=true) for the OLD container BEFORE
      // the new one is started. The toast must NOT fire on the removed event —
      // it should wait for the subsequent container-added/updated event.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-recreate-gap',
        containerId: 'c-old-gap',
        newContainerId: 'c-new-gap',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      // Old container is removed with replacementExpected=true — must NOT settle.
      dispatch('dd:sse-container-removed', {
        id: 'c-old-gap',
        name: 'nginx',
        replacementExpected: true,
      });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      // New container arrives — now the toast should fire.
      dispatch('dd:sse-container-added', { id: 'c-new-gap', name: 'nginx' });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(1);
      expect(toast.toasts.value.slice(before)[0]).toMatchObject({
        tone: 'success',
        title: 'Updated: nginx',
      });

      wrapper.unmount();
    });

    it('does settle on container-removed when replacementExpected is absent (container truly deleted)', async () => {
      // Containers that are genuinely deleted (no replacement) must still settle
      // on the removed event; the fix must only skip when replacementExpected=true.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-deleted',
        containerId: 'c-deleted',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      dispatch('dd:sse-container-removed', { id: 'c-deleted', name: 'nginx' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);
      expect(toast.toasts.value.slice(before)[0]).toMatchObject({
        tone: 'success',
        title: 'Updated: nginx',
      });

      wrapper.unmount();
    });

    it('does not double-fire when the fallback timer expires after a settle event', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-settle-then-timer',
        containerId: 'c-st',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-updated', { id: 'c-st', name: 'nginx' });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      // Fallback timer expires later — should be a no-op since entry is gone.
      await settle();
      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('handles a duplicate settle event for the same container as a no-op', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-double-settle',
        containerId: 'c-double',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-updated', { id: 'c-double', name: 'nginx' });
      dispatch('dd:sse-container-updated', { id: 'c-double', name: 'nginx' });
      await nextTick();

      // Toast fires once on the first settle; second settle is a no-op.
      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('matches a settle event by container name when no id matches', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-by-name',
        containerName: 'redis',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-updated', { name: 'redis' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('ignores container-state events with neither id nor name', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-no-settle',
        containerId: 'c-1',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-updated', {});
      dispatch('dd:sse-container-updated', { id: 'unrelated' });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      // Falls back to the timer.
      await settle();
      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('ignores container-state events with no detail at all', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        operationId: 'op-no-detail',
        containerName: 'nginx',
        batchId: null,
      });
      await nextTick();

      globalThis.dispatchEvent(new Event('dd:sse-container-updated'));
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });
  });

  describe('update-failed', () => {
    it('fires error toast for plain failure', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-f1',
        error: 'docker pull failed',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');
      expect(newToasts[0].title).toContain('nginx');

      wrapper.unmount();
    });

    it('fires warning toast for rolled-back failure', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-rb',
        error: 'health-check failed',
        rollbackReason: 'health-check',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('warning');
      expect(newToasts[0].title).toContain('nginx');

      wrapper.unmount();
    });

    it('fires success toast for cancelled (rollbackReason=cancelled)', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-cancel',
        rollbackReason: 'cancelled',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('success');
      expect(newToasts[0].title).toBe('Cancelled: nginx');

      wrapper.unmount();
    });

    it('fires success toast for cancelled (error="Cancelled by operator")', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-cancel-2',
        error: 'Cancelled by operator',
        rollbackReason: 'operator-cancel',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('success');
      expect(newToasts[0].title).toBe('Cancelled: nginx');

      wrapper.unmount();
    });

    it('fires failure toast even when operationId is missing', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        error: 'pull failed',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');

      wrapper.unmount();
    });

    it('suppresses per-container failure toast when batchId is non-null', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-bf',
        error: 'pull failed',
        batchId: 'batch-9',
      });
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });

    it('deduplicates update-failed by operationId across replays', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      const detail = {
        containerName: 'nginx',
        operationId: 'op-fail-dedup',
        error: 'pull failed',
        batchId: null,
      };
      dispatch('update-failed', detail);
      dispatch('update-failed', detail);
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('allows the same operationId to fire again after the dedup TTL expires', async () => {
      const { wrapper } = mountGlobalToast();
      const store = useToastStore();
      const addSpy = vi.spyOn(store, 'add');
      const detail = {
        containerName: 'nginx',
        operationId: 'op-fail-ttl',
        error: 'pull failed',
        batchId: null,
      };

      dispatch('update-failed', detail);
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Advance past the 6-minute completed-operation TTL so the dedup entry is cleared.
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

      dispatch('update-failed', detail);
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(2);

      addSpy.mockRestore();
      wrapper.unmount();
    });

    it('falls back to plain rolledBack copy when reason is unknown', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        operationId: 'op-rb-noreason',
        rollbackReason: '',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');

      wrapper.unmount();
    });

    it('ignores events with no detail', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      useEventStreamStore().publish('update-failed');
      await settle();

      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });

    it('falls back to "container" name on failure when containerName is missing', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', { error: 'pull failed', batchId: null });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].title).toContain('container');

      wrapper.unmount();
    });

    it('uses plain rolledBack copy when rollbackReason is whitespace and no error is set', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', {
        containerName: 'nginx',
        rollbackReason: '   ',
        batchId: null,
      });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('warning');
      expect(newToasts[0].title).toBe('Rolled back: nginx');

      wrapper.unmount();
    });

    it('uses plain updateFailed copy when no error and no rollbackReason are set', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-failed', { containerName: 'nginx', batchId: null });
      await settle();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('error');
      expect(newToasts[0].title).toBe('Update failed: nginx');

      wrapper.unmount();
    });
  });

  describe('batch-update-completed', () => {
    it('fires success toast when all containers succeeded', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('batch-update-completed', {
        batchId: 'batch-success',
        total: 3,
        succeeded: 3,
        failed: 0,
        items: [],
      });
      await nextTick();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0]).toMatchObject({
        tone: 'success',
        title: 'Updated 3 containers',
      });

      wrapper.unmount();
    });

    it('fires error toast when all containers failed', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('batch-update-completed', {
        batchId: 'batch-failed',
        total: 2,
        succeeded: 0,
        failed: 2,
        items: [],
      });
      await nextTick();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0]).toMatchObject({
        tone: 'error',
        title: 'Failed to update 2 containers',
      });

      wrapper.unmount();
    });

    it('fires warning toast for partial success', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('batch-update-completed', {
        batchId: 'batch-partial',
        total: 5,
        succeeded: 3,
        failed: 2,
        items: [],
      });
      await nextTick();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0]).toMatchObject({
        tone: 'warning',
        title: 'Updated 3 of 5 containers; 2 failed',
      });

      wrapper.unmount();
    });

    it('deduplicates by batchId on replay', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      const detail = {
        batchId: 'batch-dedup',
        total: 1,
        succeeded: 1,
        failed: 0,
        items: [],
      };
      dispatch('batch-update-completed', detail);
      dispatch('batch-update-completed', detail);
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('still fires a toast when batchId is missing entirely', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('batch-update-completed', {
        total: 1,
        succeeded: 1,
        failed: 0,
        items: [],
      });
      await nextTick();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('success');

      wrapper.unmount();
    });

    it('coerces missing total/succeeded/failed to 0', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('batch-update-completed', { batchId: 'batch-empty', items: [] });
      await nextTick();

      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(1);
      expect(newToasts[0].tone).toBe('success');

      wrapper.unmount();
    });

    it('ignores events with no detail', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      useEventStreamStore().publish('batch-update-completed');
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      wrapper.unmount();
    });
  });

  describe('lifecycle', () => {
    it('removes listeners and cancels pending timers on unmount', async () => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerName: 'nginx',
        operationId: 'op-pending',
        batchId: null,
      });
      // Unmount before the settle delay completes.
      wrapper.unmount();
      await settle();

      // The pending toast must have been cancelled.
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      // Subsequent events must be ignored after unmount.
      dispatch('update-applied', {
        containerName: 'redis',
        operationId: 'op-after-unmount',
        batchId: null,
      });
      await settle();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);
    });

    it('refuses a duplicate installation and logs an error', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const first = mountGlobalToast();

      // Second install must bail with an error log rather than register a
      // second set of listeners. If the guard failed, the next dispatch would
      // double-fire — so the assertion below also covers that.
      const second = mountGlobalToast();
      const myErrors = errorSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('useGlobalUpdateToast'),
      );
      expect(myErrors).toHaveLength(1);
      expect(myErrors[0][0]).toMatch(/already installed/i);

      const before = first.toast.toasts.value.length;
      dispatch('update-applied', {
        containerId: 'c-dup',
        containerName: 'nginx',
        operationId: 'op-dup',
        batchId: null,
      });
      await settle();
      expect(first.toast.toasts.value.slice(before)).toHaveLength(1);

      second.wrapper.unmount();
      first.wrapper.unmount();
      errorSpy.mockRestore();
    });

    it('allows reinstallation after the original scope disposes', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const first = mountGlobalToast();
      first.wrapper.unmount();

      // After dispose, the module-level `installed` flag resets, so a fresh
      // install on a new App.vue mount (e.g., after a hot reload) works
      // without an error log.
      const second = mountGlobalToast();
      const myErrors = errorSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('useGlobalUpdateToast'),
      );
      expect(myErrors).toHaveLength(0);

      second.wrapper.unmount();
      errorSpy.mockRestore();
    });

    it('evicts the oldest dedup entry once the cap is reached', async () => {
      const { wrapper } = mountGlobalToast();
      const store = useToastStore();
      const addSpy = vi.spyOn(store, 'add');

      // Fire the bookkeeping operationId first so it is the oldest in the map.
      dispatch('update-applied', {
        containerName: 'first',
        operationId: 'op-first',
        batchId: null,
      });
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Fill the dedup map up to its cap with 500 more distinct operationIds.
      // After 500 of these (size briefly reaches 501 in flight), the cap check
      // evicts the oldest entry (`op-first`).
      for (let i = 0; i < 500; i += 1) {
        dispatch('update-applied', {
          containerName: `c-${i}`,
          operationId: `op-fill-${i}`,
          batchId: null,
        });
      }
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(501);

      // Replay `op-first`. If it had still been in the dedup map this would
      // be suppressed; eviction must allow it to fire again.
      dispatch('update-applied', {
        containerName: 'first',
        operationId: 'op-first',
        batchId: null,
      });
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(502);

      wrapper.unmount();
    });

    it('does not silently swallow a failed event after applied for the same operationId', async () => {
      // The dedup map keys by event kind ("applied" vs "failed") so an out-of-
      // order replay where applied lands first must not block the subsequent
      // failed event for the same operationId from firing its own toast.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      const detail = {
        containerId: 'c-race',
        containerName: 'nginx',
        operationId: 'op-applied-then-failed',
        batchId: null,
      };

      dispatch('update-applied', detail);
      await settle();
      const afterApplied = toast.toasts.value.slice(before);
      expect(afterApplied).toHaveLength(1);
      expect(afterApplied[0]).toMatchObject({ tone: 'success', title: 'Updated: nginx' });

      dispatch('update-failed', { ...detail, error: 'pull failed' });
      await settle();

      const allNew = toast.toasts.value.slice(before);
      expect(allNew).toHaveLength(2);
      expect(allNew[1]).toMatchObject({ tone: 'error' });
      expect(allNew[1].title).toContain('nginx');

      wrapper.unmount();
    });

    it('does not silently swallow an applied event after failed for the same operationId', async () => {
      // Mirror of the previous case for the reverse race ordering.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      const detail = {
        containerId: 'c-race-2',
        containerName: 'redis',
        operationId: 'op-failed-then-applied',
        batchId: null,
      };

      dispatch('update-failed', { ...detail, error: 'transient' });
      await settle();
      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      dispatch('update-applied', detail);
      await settle();

      const allNew = toast.toasts.value.slice(before);
      expect(allNew).toHaveLength(2);
      expect(allNew[1]).toMatchObject({ tone: 'success', title: 'Updated: redis' });

      wrapper.unmount();
    });

    it('tracks same-name sibling containers independently by container id so one agent update does not suppress the other (#290)', async () => {
      // Regression: two containers with identical display names but different ids
      // (e.g. the same service on two agents) must each produce their own toast.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      // Agent-A fires first
      dispatch('update-applied', {
        containerId: 'c-agent-a',
        containerName: 'nginx',
        operationId: 'op-agent-a',
        batchId: null,
      });
      // Agent-B fires second — same display name, different id and operationId
      dispatch('update-applied', {
        containerId: 'c-agent-b',
        containerName: 'nginx',
        operationId: 'op-agent-b',
        batchId: null,
      });
      await settle();

      // Both toasts must fire — the second must not be suppressed by the first
      const newToasts = toast.toasts.value.slice(before);
      expect(newToasts).toHaveLength(2);
      expect(newToasts.every((t) => t.title === 'Updated: nginx')).toBe(true);

      wrapper.unmount();
    });

    it('does not clobber anonymous (no operationId) pending toasts across different containers', async () => {
      // Two concurrent in-flight updates with no operationId — each gets a
      // distinct synthetic key. A settle event for one container must fire
      // only that container's toast, not both.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'c-anon-1',
        containerName: 'nginx',
        batchId: null,
      });
      dispatch('update-applied', {
        containerId: 'c-anon-2',
        containerName: 'redis',
        batchId: null,
      });
      await nextTick();
      expect(toast.toasts.value.slice(before)).toHaveLength(0);

      dispatch('dd:sse-container-updated', { id: 'c-anon-1', name: 'nginx' });
      await nextTick();

      const fired = toast.toasts.value.slice(before);
      expect(fired).toHaveLength(1);
      expect(fired[0].title).toBe('Updated: nginx');

      // The redis toast must still be pending until its own settle event.
      dispatch('dd:sse-container-updated', { id: 'c-anon-2', name: 'redis' });
      await nextTick();
      const afterSecond = toast.toasts.value.slice(before);
      expect(afterSecond).toHaveLength(2);
      expect(afterSecond[1].title).toBe('Updated: redis');

      wrapper.unmount();
    });

    it('covers indexPendingByContainer falsy-keys path: two pendings sharing containerId reuse the existing Set', async () => {
      // Line 125 falsy branch: when the bucket already exists,
      // `if (!keys)` is false and no new Set is created.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'shared-c1',
        containerName: 'nginx',
        operationId: 'op-shared-1',
        batchId: null,
      });
      dispatch('update-applied', {
        containerId: 'shared-c1',
        containerName: 'redis',
        operationId: 'op-shared-2',
        batchId: null,
      });
      await settle();

      // Both toasts fire (2 distinct operationIds, same containerId).
      expect(toast.toasts.value.slice(before)).toHaveLength(2);

      wrapper.unmount();
    });

    it('covers unindexPending !keys continue: same containerId and newContainerId causes second loop iteration to find no bucket', async () => {
      // Line 137 truthy branch: queue a pending with containerId === newContainerId.
      // On settle, unindexPending iterates [id, id]. The first iteration deletes
      // the bucket (size=0 → delete). The second iteration finds nothing → continue.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'same-c',
        newContainerId: 'same-c',
        containerName: 'nginx',
        operationId: 'op-same-ids',
        batchId: null,
      });
      await nextTick();

      dispatch('dd:sse-container-updated', { id: 'same-c', name: 'nginx' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('covers unindexPending keys.size > 0 path: shared bucket not deleted when another key still exists', async () => {
      // Line 139 falsy branch: two pendings with the same containerId share one bucket.
      // Settling by id removes key1; unindexPending deletes key1 from the Set but
      // the Set still has key2 (size=1), so line 140 (delete bucket) is skipped.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'multi-c',
        containerName: 'nginx',
        operationId: 'op-multi-1',
        batchId: null,
      });
      dispatch('update-applied', {
        containerId: 'multi-c',
        containerName: 'redis',
        operationId: 'op-multi-2',
        batchId: null,
      });
      await nextTick();

      // Settle the first key via container-state event (hits the id-index fast path
      // and iterates the full keys set). Both toasts are fired because
      // settleByContainer iterates all keys for the container.
      dispatch('dd:sse-container-updated', { id: 'multi-c', name: 'nginx' });
      await nextTick();

      // Both fire since both share the same containerId bucket.
      expect(toast.toasts.value.slice(before)).toHaveLength(2);

      wrapper.unmount();
    });

    it('covers settleByContainer early-return when containerName is undefined after id match', async () => {
      // Line 194 truthy branch: settleByContainer with a containerId that has a
      // pending match AND containerName is undefined → return before name scan.
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;

      dispatch('update-applied', {
        containerId: 'cid-only',
        containerName: 'nginx',
        operationId: 'op-cid-only',
        batchId: null,
      });
      await nextTick();

      // Dispatch container-state with id only — no name field → containerName=undefined.
      dispatch('dd:sse-container-updated', { id: 'cid-only' });
      await nextTick();

      expect(toast.toasts.value.slice(before)).toHaveLength(1);

      wrapper.unmount();
    });

    it('does not evict when the dedup map is below the cap', async () => {
      const { wrapper } = mountGlobalToast();
      const store = useToastStore();
      const addSpy = vi.spyOn(store, 'add');

      dispatch('update-applied', {
        containerName: 'first',
        operationId: 'op-first',
        batchId: null,
      });
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Fill far below the cap; the oldest entry must NOT be evicted, so a
      // replay of `op-first` should still be deduplicated.
      for (let i = 0; i < 50; i += 1) {
        dispatch('update-applied', {
          containerName: `c-${i}`,
          operationId: `op-fill-${i}`,
          batchId: null,
        });
      }
      await settle();

      dispatch('update-applied', {
        containerName: 'first',
        operationId: 'op-first',
        batchId: null,
      });
      await settle();
      expect(addSpy).toHaveBeenCalledTimes(51);

      wrapper.unmount();
    });
  });

  describe('operations that replaced no container', () => {
    const batch = (counts: Record<string, number>) => ({
      batchId: `batch-${JSON.stringify(counts)}`,
      total: 3,
      succeeded: 3,
      failed: 0,
      ...counts,
    });
    const toastsFor = async (event: string, detail: Record<string, unknown>) => {
      const { wrapper, toast } = mountGlobalToast();
      const before = toast.toasts.value.length;
      dispatch(event, detail);
      await nextTick();
      const shown = toast.toasts.value.slice(before).map(({ tone, title }) => ({ tone, title }));
      wrapper.unmount();
      return shown;
    };
    const t = (key: string, values: Record<string, unknown>) =>
      i18n.global.t(`containersView.toast.${key}`, values);

    it('says a dry run replaced nothing, without waiting for a container event', async () => {
      expect(
        await toastsFor('update-applied', {
          containerName: 'nginx',
          operationId: 'op-dry',
          phase: 'dryrun',
        }),
      ).toEqual([{ tone: 'info', title: t('dryRunFinished', { name: 'nginx' }) }]);
    });

    it('counts only replaced containers as updated', async () => {
      expect(await toastsFor('batch-update-completed', batch({ staged: 1, dryRun: 1 }))).toEqual([
        { tone: 'info', title: t('batchStagedNoGroup', { count: 1 }) },
        { tone: 'info', title: t('batchDryRunNoGroup', { count: 1 }) },
        { tone: 'success', title: t('batchUpdatedNoGroup', { count: 1 }) },
      ]);
    });

    it('claims no update when every operation was staged', async () => {
      expect(await toastsFor('batch-update-completed', batch({ staged: 3 }))).toEqual([
        { tone: 'info', title: t('batchStagedNoGroup', { count: 3 }) },
      ]);
    });

    it('reports a partial failure without the unreplaced containers', async () => {
      expect(
        await toastsFor('batch-update-completed', batch({ succeeded: 2, failed: 1, dryRun: 1 })),
      ).toEqual([
        { tone: 'info', title: t('batchDryRunNoGroup', { count: 1 }) },
        {
          tone: 'warning',
          title: t('batchPartialNoGroup', { succeeded: 1, total: 3, failed: 1 }),
        },
      ]);
    });

    it('takes the phases from the operation records when the summary has no counts', async () => {
      const operations = useOperationStore();
      for (const [operationId, phase] of [
        ['op-dry', 'dryrun'],
        ['op-staged', 'staged'],
        ['op-done', 'succeeded'],
      ] as const) {
        operations.applyOperationChanged({
          operationId,
          containerName: operationId,
          status: 'succeeded',
          phase,
        });
      }
      const item = (operationId: string, status = 'succeeded') => ({ operationId, status });

      expect(
        await toastsFor('batch-update-completed', {
          batchId: 'batch-legacy',
          total: 4,
          succeeded: 3,
          failed: 1,
          items: [item('op-dry'), item('op-staged'), item('op-done'), item('op-bad', 'failed')],
        }),
      ).toEqual([
        { tone: 'info', title: t('batchStagedNoGroup', { count: 1 }) },
        { tone: 'info', title: t('batchDryRunNoGroup', { count: 1 }) },
        {
          tone: 'warning',
          title: t('batchPartialNoGroup', { succeeded: 1, total: 4, failed: 1 }),
        },
      ]);
    });

    it('reports only the failure when nothing else was replaced', async () => {
      expect(
        await toastsFor('batch-update-completed', batch({ succeeded: 2, failed: 1, dryRun: 2 })),
      ).toEqual([
        { tone: 'info', title: t('batchDryRunNoGroup', { count: 2 }) },
        { tone: 'error', title: t('batchFailedNoGroup', { count: 1 }) },
      ]);
    });
  });
});
