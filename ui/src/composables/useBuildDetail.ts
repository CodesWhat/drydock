import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import {
  type Build,
  BuildApiError,
  type BuildLogLine,
  type BuildStatus,
  type BuildStep,
  buildLogStreamUrl,
  getBuild,
  getBuildLog,
} from '../services/builds';
import { createManagedEventSource } from '../stores/eventStream';
import { isActive } from '../utils/build-display';
import { errorMessage } from '../utils/error';

const RETRY_MS = 5000;
const CLOSED = 2;

/** One build: a snapshot, its kept log, and the live stream while anything runs. */
export function useBuildDetail(id: string) {
  const build = ref<Build | null>(null);
  const lines = shallowRef<BuildLogLine[]>([]);
  const loading = ref(true);
  const error = ref('');
  const missing = ref(false);
  const connected = ref(true);
  const now = ref(Date.now());
  const lastOutputAt = ref(Date.now());

  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let lastSeq = 0;
  let generation = 0;

  const running = computed(
    () =>
      !!build.value &&
      (isActive(build.value.status) || build.value.pushes.some((push) => isActive(push.status))),
  );

  function close() {
    source?.close();
    source = undefined;
    clearTimeout(retry);
    clearInterval(clock);
  }

  function heard() {
    lastOutputAt.value = Date.now();
    now.value = Date.now();
  }

  function on<T>(type: string, handle: (data: T) => void) {
    source?.addEventListener(type, (event) => handle(JSON.parse((event as MessageEvent).data)));
  }

  function applyStep(step: BuildStep) {
    const current = build.value as Build;
    const known = current.steps.some((candidate) => candidate.id === step.id);
    current.steps = known
      ? current.steps.map((candidate) => (candidate.id === step.id ? step : candidate))
      : [...current.steps, step];
    heard();
  }

  function open(cursor: number) {
    source = createManagedEventSource(buildLogStreamUrl(id, cursor));
    source.onopen = () => {
      connected.value = true;
    };
    source.onerror = () => {
      connected.value = false;
      // The browser reconnects on its own unless the server refused the stream.
      if (source?.readyState === CLOSED) {
        retry = setTimeout(reload, RETRY_MS);
      }
    };
    on<BuildLogLine>('log', (line) => {
      if (line.seq > lastSeq) {
        lastSeq = line.seq;
        lines.value = [...lines.value, line];
        heard();
      }
    });
    on<BuildStep>('step', applyStep);
    on<{ kind: string; status: BuildStatus }>('status', ({ kind, status }) => {
      if (kind === 'build') {
        (build.value as Build).status = status;
      }
    });
    on('gap', () => {
      connected.value = false;
    });
    on('reset', () => void reload());
    on('end', () => void reload());
    heard();
    clock = setInterval(() => {
      if (connected.value) {
        now.value = Date.now();
      }
    }, 1000);
  }

  async function reload() {
    close();
    const mine = ++generation;
    try {
      const snapshot = await getBuild(id);
      const log = await getBuildLog(id);
      if (mine !== generation) {
        return;
      }
      missing.value = false;
      build.value = snapshot;
      lines.value = log.data;
      lastSeq = log.data.at(-1)?.seq ?? 0;
      error.value = '';
      connected.value = true;
      now.value = Date.now();
      if (running.value) {
        open(snapshot.cursor);
      }
    } catch (failure: unknown) {
      if (mine !== generation) {
        return;
      }
      missing.value = failure instanceof BuildApiError && failure.status === 404;
      error.value = errorMessage(failure);
      if (build.value && !missing.value) {
        connected.value = false;
        retry = setTimeout(reload, RETRY_MS);
      }
    } finally {
      loading.value = false;
    }
  }

  onMounted(reload);
  onUnmounted(() => {
    generation += 1;
    close();
  });

  return { build, lines, loading, error, missing, connected, now, lastOutputAt, running, reload };
}
