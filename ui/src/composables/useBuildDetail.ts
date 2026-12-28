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

interface BuildEventHandlers {
  log: (line: BuildLogLine) => void;
  step: (step: BuildStep) => void;
  status: (status: BuildStatus) => void;
  setConnected: (connected: boolean) => void;
  tick: () => void;
  reload: () => void;
  retry: () => void;
}

function connectBuildStream(id: string, cursor: number, handlers: BuildEventHandlers) {
  const source = createManagedEventSource(buildLogStreamUrl(id, cursor));

  function on<T>(type: string, handle: (data: T) => void) {
    source.addEventListener(type, (event) => handle(JSON.parse((event as MessageEvent).data)));
  }

  let connected = true;
  function setConnected(next: boolean) {
    connected = next;
    handlers.setConnected(next);
  }

  source.onopen = () => setConnected(true);
  source.onerror = () => {
    setConnected(false);
    // The browser reconnects on its own unless the server refused the stream.
    if (source.readyState === CLOSED) handlers.retry();
  };
  on('log', handlers.log);
  on('step', handlers.step);
  on<{ kind: string; status: BuildStatus }>('status', ({ kind, status }) => {
    if (kind === 'build') handlers.status(status);
  });
  source.addEventListener('gap', () => setConnected(false));
  source.addEventListener('reset', handlers.reload);
  source.addEventListener('end', handlers.reload);
  const clock = setInterval(() => {
    if (connected) handlers.tick();
  }, 1000);

  return () => {
    source.close();
    clearInterval(clock);
  };
}

function updateStep(steps: readonly BuildStep[], step: BuildStep): BuildStep[] {
  const known = steps.some((candidate) => candidate.id === step.id);
  return known
    ? steps.map((candidate) => (candidate.id === step.id ? step : candidate))
    : [...steps, step];
}

function buildHasActiveWork(build: Build | null): boolean {
  return !!build && (isActive(build.status) || build.pushes.some((push) => isActive(push.status)));
}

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

  let disconnect: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastSeq = 0;
  let generation = 0;

  const running = computed(() => buildHasActiveWork(build.value));

  function close() {
    disconnect?.();
    disconnect = undefined;
    clearTimeout(retry);
  }

  function heard() {
    lastOutputAt.value = Date.now();
    now.value = Date.now();
  }

  function open(cursor: number) {
    disconnect = connectBuildStream(id, cursor, {
      setConnected: (next) => {
        connected.value = next;
      },
      tick: () => {
        now.value = Date.now();
      },
      retry: () => {
        retry = setTimeout(reload, RETRY_MS);
      },
      log: (line) => {
        if (line.seq > lastSeq) {
          lastSeq = line.seq;
          lines.value = [...lines.value, line];
          heard();
        }
      },
      step: (step) => {
        const current = build.value as Build;
        current.steps = updateStep(current.steps, step);
        heard();
      },
      status: (status) => {
        (build.value as Build).status = status;
      },
      reload: () => void reload(),
    });
    heard();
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
