import { onMounted, onScopeDispose, type Ref, ref, shallowRef, watch } from 'vue';
import {
  connectGpuStream,
  type GpuHistoryPoint,
  type GpuRange,
  type GpuView,
  getGpus,
} from '../services/gpu';

type GpuRangeRef = Readonly<Ref<GpuRange>>;

function createGpuSnapshotRequest(
  range: GpuRangeRef | undefined,
  receive: (snapshot: GpuView) => void,
) {
  const loading = ref(false);
  const failed = ref(false);
  let request: AbortController | undefined;

  async function reload() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading.value = true;
    failed.value = false;
    try {
      const snapshot = await getGpus(range?.value ?? '1h', controller.signal);
      if (!controller.signal.aborted) receive(snapshot);
    } catch {
      if (!controller.signal.aborted) failed.value = true;
    } finally {
      if (request === controller) {
        request = undefined;
        loading.value = false;
      }
    }
  }

  function stop() {
    request?.abort();
    request = undefined;
    failed.value = false;
    loading.value = false;
  }

  return { loading, failed, reload, stop };
}

function createGpuMonitor(range: GpuRangeRef | undefined, live: boolean) {
  const view = shallowRef<GpuView>();
  const history = shallowRef<Map<string, GpuHistoryPoint[]>>(new Map());
  let disconnect: (() => void) | undefined;
  let historyVersion: number | undefined;

  const request = createGpuSnapshotRequest(range, receiveSnapshot);

  function receiveSnapshot(snapshot: GpuView) {
    if (!disconnect) view.value = snapshot;
    if (range) {
      history.value = new Map(snapshot.data.map((gpu) => [gpu.id, gpu.history ?? []]));
      historyVersion = snapshot.historyVersion;
    }
    if (live && !disconnect && snapshot.sources.length) {
      disconnect = connectGpuStream(receiveLiveSnapshot);
    }
  }

  function receiveLiveSnapshot(snapshot: GpuView) {
    view.value = snapshot;
    if (range && !request.loading.value && snapshot.historyVersion !== historyVersion) {
      void request.reload();
    }
  }

  function stop() {
    request.stop();
    disconnect?.();
    disconnect = undefined;
    historyVersion = undefined;
    view.value = undefined;
    history.value = new Map();
  }

  return { ...request, view, history, stop };
}

export function useGpuMonitoring({
  enabled = ref(true),
  range,
  live = true,
}: {
  enabled?: Readonly<Ref<boolean>>;
  range?: GpuRangeRef;
  live?: boolean;
} = {}) {
  const { stop, ...monitor } = createGpuMonitor(range, live);
  let mounted = false;

  watch(enabled, (active) => {
    if (!mounted) return;
    if (active) void monitor.reload();
    else stop();
  });
  if (range) {
    watch(range, () => {
      if (!mounted || !enabled.value) return;
      monitor.history.value = new Map();
      void monitor.reload();
    });
  }
  onMounted(() => {
    mounted = true;
    if (enabled.value) void monitor.reload();
  });
  onScopeDispose(stop);

  return monitor;
}
