import { onScopeDispose, type Ref, ref, watch } from 'vue';
import { i18n } from '../../boot/i18n';
import {
  getOperationsSummary,
  type OperationsSummary,
  type OperationsSummaryRange,
} from '../../services/operations';
import { useEventStreamStore } from '../../stores/eventStream';
import { errorMessage } from '../../utils/error';
import { createRealtimeRefreshScheduler } from './useDashboardData.helpers';

const DASHBOARD_HISTORY_DEBOUNCE_MS = 1_000;
const DASHBOARD_HISTORY_DEFAULT_RANGE: OperationsSummaryRange = '30d';

const HISTORY_REFRESH_EVENTS = ['dd:sse-connected', 'dd:sse-resync-required'] as const;
const HISTORY_STREAM_EVENTS = ['update-applied', 'update-failed'] as const;

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/**
 * Update outcomes per day for the opt-in Update History widget. Fetches only
 * while `enabled` is true and re-reads when the range changes or an update
 * finishes, so a hidden widget costs no requests.
 */
export function useDashboardOperationsHistory(options: { enabled: Ref<boolean> }) {
  const eventStream = useEventStreamStore();
  const range = ref<OperationsSummaryRange>(DASHBOARD_HISTORY_DEFAULT_RANGE);
  const summary = ref<OperationsSummary | undefined>(undefined);
  const loading = ref(false);
  const error = ref<string | null>(null);

  let requestId = 0;
  let listening = false;

  async function refresh() {
    const current = ++requestId;
    loading.value = summary.value === undefined;
    try {
      const data = await getOperationsSummary(range.value);
      if (current !== requestId) return;
      summary.value = data;
      error.value = null;
    } catch (e: unknown) {
      if (current !== requestId) return;
      error.value = errorMessage(e, i18n.global.t('dashboardView.operationsHistory.loadFailed'));
    } finally {
      if (current === requestId) loading.value = false;
    }
  }

  const scheduler = createRealtimeRefreshScheduler({
    debounceMs: DASHBOARD_HISTORY_DEBOUNCE_MS,
    refreshFull: () => {
      void refresh();
    },
  });

  const listener = () => {
    if (isPageVisible()) scheduler.schedule('full');
  };
  let unsubscribeEventStream: Array<() => void> = [];

  function start() {
    listening = true;
    for (const name of HISTORY_REFRESH_EVENTS) {
      globalThis.addEventListener(name, listener);
    }
    unsubscribeEventStream = HISTORY_STREAM_EVENTS.map((name) =>
      eventStream.subscribe(name, listener),
    );
    void refresh();
  }

  function stop() {
    if (!listening) return;
    listening = false;
    for (const name of HISTORY_REFRESH_EVENTS) {
      globalThis.removeEventListener(name, listener);
    }
    for (const unsubscribe of unsubscribeEventStream) {
      unsubscribe();
    }
    unsubscribeEventStream = [];
    scheduler.dispose();
    requestId += 1;
  }

  watch(
    options.enabled,
    (enabled) => {
      if (enabled) start();
      else stop();
    },
    { immediate: true },
  );

  watch(range, () => {
    // A range switch drops the stale bars so the widget shows loading, not the old window.
    summary.value = undefined;
    if (listening) void refresh();
  });

  onScopeDispose(stop);

  return { error, loading, range, refresh, summary };
}
