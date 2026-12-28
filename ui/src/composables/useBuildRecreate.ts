import { computed, ref, watch, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { type Build, recreateBuildContainers } from '../services/builds';
import { getUpdateOperationById } from '../services/container';
import { type UiUpdateOperation, useOperationStore } from '../stores/operations';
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
  buildId: string;
  containerId: string;
  name: string;
  operationId?: string;
  error?: string;
  /** Last state the operation store held, kept after the store prunes it. */
  operation?: UiUpdateOperation;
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
  // Keyed by the submitted container ID; a name can pass to an unrelated container.
  const outcomes = ref(new Map<string, Outcome>());

  const liveOperation = (known: Outcome) =>
    known.operationId ? operations.byId[known.operationId] : undefined;
  const operationOf = (known: Outcome) => liveOperation(known) ?? known.operation;

  watchEffect(() => {
    for (const known of outcomes.value.values()) {
      const live = liveOperation(known);
      if (live) known.operation = live;
    }
  });

  /** This build's requests, with the ID each replacement came back under. */
  const submitted = computed(() =>
    [...outcomes.value.values()]
      .filter((known) => known.buildId === options.build().id)
      .map(({ containerId, name, ...known }) => ({
        containerId,
        name,
        newContainerId: operationOf({ containerId, name, ...known })?.newContainerId,
      })),
  );

  /** The submitted ID whose result belongs to a listed container. */
  function submittedId(containerId: string) {
    const found =
      submitted.value.find((request) => request.containerId === containerId) ??
      submitted.value.find((request) => request.newContainerId === containerId);
    return found?.containerId;
  }

  function outcome(containerId: string) {
    const known = outcomes.value.get(containerId);
    if (!known) return undefined;
    if (known.error) return { state: 'failed' as const, error: known.error };
    const operation = operationOf(known);
    if (!operation) return { state: 'started' as const, error: undefined };
    if (operation.status === 'succeeded' && operation.phase === 'dryrun') {
      return { state: 'dryRun' as const, error: operation.error };
    }
    return { state: STATES[operation.status], error: operation.error };
  }

  function pending(containerId: string) {
    const state = outcome(containerId)?.state;
    return (
      !!outcomes.value.get(containerId)?.operationId && (state === 'started' || state === 'running')
    );
  }

  const eligible = computed(() => {
    const build = options.build();
    if (!options.canAct() || !build.actions.recreate.allowed || !build.imageId) return [];
    return options
      .users()
      .filter(
        (user) => user.selectable && !user.current && !pending(submittedId(user.id) ?? user.id),
      );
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
      waiting.map(async (containerId) => {
        const operationId = outcomes.value.get(containerId)?.operationId as string;
        // A failed lookup leaves the row waiting for the next refresh.
        const found = await getUpdateOperationById(operationId).catch(() => undefined);
        if (found === null) outcomes.value.delete(containerId);
        if (!found) return;
        const { status, phase, lastError, completedAt, newContainerId } = found;
        operations.upsertOperation({
          operationId,
          status,
          ...(phase ? { phase } : {}),
          ...(lastError ? { error: lastError } : {}),
          ...(completedAt ? { completedAt } : {}),
          ...(newContainerId ? { newContainerId } : {}),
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
        outcomes.value.set(result.containerId, { buildId: id, ...result });
      }
      // The terminal event or a resync can land before the IDs are known here.
      void reconcile();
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

  return {
    selected,
    chosen,
    eligibleIds,
    busy,
    error,
    submitted,
    submittedId,
    outcome,
    ask,
    reconcile,
  };
}
