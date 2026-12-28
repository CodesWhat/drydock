import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { type BuildSummary, getBuild, listAllBuilds } from '../services/builds';
import { isActive, stepProgress } from '../utils/build-display';
import { errorMessage } from '../utils/error';

const ACTIVE_POLL_MS = 3000;
const RETRY_MS = 10_000;
const IDLE_BADGE_POLL_MS = 15_000;

type Progress = NonNullable<ReturnType<typeof stepProgress>>;

/** The build history, refreshed while something is running. */
export function useBuildList({ summaryOnly = false } = {}) {
  const builds = shallowRef<BuildSummary[]>([]);
  const progress = ref<Record<string, Progress>>({});
  const loading = ref(true);
  const error = ref('');
  const updatedAt = ref(0);
  const now = ref(Date.now());

  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

  async function readProgress(running: readonly BuildSummary[]) {
    const entries = await Promise.all(
      running.map(async ({ id }) => {
        const build = await getBuild(id).catch(() => undefined);
        const found = build && stepProgress(build.steps);
        return found ? ([id, found] as const) : undefined;
      }),
    );
    return Object.fromEntries(entries.filter((entry) => entry !== undefined));
  }

  async function refresh() {
    clearTimeout(timer);
    let again: number | undefined;
    try {
      const next = await listAllBuilds();
      const running = next.filter((build) => isActive(build.status));
      const steps = summaryOnly ? {} : await readProgress(running);
      if (gone) {
        return;
      }
      builds.value = next;
      progress.value = steps;
      error.value = '';
      updatedAt.value = Date.now();
      if (running.length > 0) {
        again = ACTIVE_POLL_MS;
      } else if (summaryOnly) {
        again = IDLE_BADGE_POLL_MS;
      }
    } catch (failure: unknown) {
      error.value = errorMessage(failure);
      again = RETRY_MS;
    }
    if (gone) {
      return;
    }
    now.value = Date.now();
    loading.value = false;
    if (again) {
      timer = setTimeout(refresh, again);
    }
  }

  onMounted(refresh);
  onUnmounted(() => {
    gone = true;
    clearTimeout(timer);
  });

  return { builds, progress, loading, error, updatedAt, now, refresh };
}
