import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { type Build, recreateBuildContainers } from '../services/builds';
import { getUpdateOperationById } from '../services/container';
import { useOperationStore } from '../stores/operations';
import type { ContainerUpdateOperationStatus } from '../types/update-operation';
import type { BuildUser } from '../utils/build-users';
import { errorMessage } from '../utils/error';
import { useConfirmDialog } from './useConfirmDialog';

const STATES = {
  queued: 'running',
  'in-progress': 'running',
  succeeded: 'done',
  failed: 'failed',
  expired: 'failed',
  'rolled-back': 'rolledBack',
  'skipped-dependency': 'skipped',
} as const satisfies Record<ContainerUpdateOperationStatus, string>;

interface Outcome {
  operationId?: string;
  error?: string;
}

/** Choosing containers on an older image and recreating them from the built one. */
export function useBuildRecreate(options: {
  build: () => Build;
  users: () => BuildUser[];
  canAct: () => boolean;
  sent: () => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirmDialog();
  const operations = useOperationStore();
  const selected = ref<string[]>([]);
  const busy = ref(false);
  const error = ref('');
  // Keyed by name: a recreated container comes back under a new ID.
  const outcomes = ref(new Map<string, Outcome>());

  function outcome(name: string) {
    const known = outcomes.value.get(name);
    if (!known) return undefined;
    if (known.error) return { state: 'failed' as const, error: known.error };
    const operation = known.operationId ? operations.byId[known.operationId] : undefined;
    if (!operation) return { state: 'started' as const, error: undefined };
    if (operation.status === 'succeeded' && operation.phase === 'dryrun') {
      return { state: 'dryRun' as const, error: undefined };
    }
    return { state: STATES[operation.status], error: operation.error };
  }

  function pending(name: string) {
    const state = outcome(name)?.state;
    return !!outcomes.value.get(name)?.operationId && (state === 'started' || state === 'running');
  }

  const eligible = computed(() => {
    const build = options.build();
    if (!options.canAct() || !build.actions.recreate.allowed || !build.imageId) return [];
    return options.users().filter((user) => !user.current && !pending(user.name));
  });
  const eligibleIds = computed(() => new Set(eligible.value.map((user) => user.id)));
  const chosen = computed(() => eligible.value.filter((user) => selected.value.includes(user.id)));

  watch(eligibleIds, (ids) => {
    selected.value = selected.value.filter((id) => ids.has(id));
  });

  /** Asks the server about rows still waiting, in case their live events were missed. */
  async function reconcile() {
    const waiting = [...outcomes.value.keys()].filter(pending);
    await Promise.all(
      waiting.map(async (name) => {
        const operationId = outcomes.value.get(name)?.operationId as string;
        // A failed lookup leaves the row waiting for the next refresh.
        const found = await getUpdateOperationById(operationId).catch(() => undefined);
        if (found === null) outcomes.value.delete(name);
        if (!found) return;
        const { status, phase, lastError, completedAt } = found;
        operations.upsertOperation({
          operationId,
          status,
          ...(phase ? { phase } : {}),
          ...(lastError ? { error: lastError } : {}),
          ...(completedAt ? { completedAt } : {}),
        });
      }),
    );
  }

  async function send(id: string, imageId: string, requested: string[]) {
    const containers = requested.filter((container) => eligibleIds.value.has(container));
    if (!containers.length) return;
    busy.value = true;
    error.value = '';
    try {
      for (const result of await recreateBuildContainers(id, { imageId, containers })) {
        outcomes.value.set(result.name, result);
      }
      selected.value = [];
      options.sent();
    } catch (failure: unknown) {
      error.value = errorMessage(failure);
    } finally {
      busy.value = false;
    }
  }

  function ask() {
    const { id, hostName, tag, imageId } = options.build();
    const targets = [...chosen.value];
    confirm.require({
      header: t('buildsView.recreate.title'),
      message: t('buildsView.recreate.body', {
        host: hostName,
        tag,
        id: imageId?.slice(0, 19),
        names: targets.map((user) => user.name).join(', '),
      }),
      severity: 'warn',
      acceptLabel: t('buildsView.recreate.accept'),
      rejectLabel: t('common.cancel'),
      accept: () =>
        send(
          id,
          imageId as string,
          targets.map((user) => user.id),
        ),
    });
  }

  return { selected, chosen, eligibleIds, busy, error, outcome, ask, reconcile };
}
