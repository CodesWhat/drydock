import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import { setI18nLocale } from '@/boot/i18n';
import { resetDependencyGraphState } from '@/composables/useDependencyGraph';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { _resetScanLifecycleStateForTests } from '@/composables/useScanLifecycle';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import type { Container } from '@/types/container';
import { prunePendingActionsState } from '@/views/containers/useContainerActions';
import {
  installMockDefaults,
  makeContainer,
  mountActionsHarness,
  unmountAll,
} from '../../helpers/containerActionsMutants';

vi.mock('@/composables/useConfirmDialog', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.confirmDialogModule;
});
vi.mock('@/services/backup', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.backupServiceModule;
});
vi.mock('@/services/container', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.containerServiceModule;
});
vi.mock('@/services/container-actions', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.containerActionsServiceModule;
});
vi.mock('@/services/preview', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.previewServiceModule;
});
vi.mock('@/composables/useToast', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.toastModule;
});
vi.mock('@/composables/useServerFeatures', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.serverFeaturesModule;
});

beforeEach(() => {
  setActivePinia(createPinia());
  setI18nLocale('en');
  vi.useRealTimers();
  vi.resetAllMocks();
  _resetScanLifecycleStateForTests();
  useOperationDisplayHold().clearAllOperationDisplayHolds();
  useUpdateBatches().batches.value = new Map();
  resetDependencyGraphState();
  installMockDefaults();
});

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('useContainerActions mutants: client-side group queue', () => {
  it('leaves the group queue untouched when the settled key was never queued', () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const groupUpdateQueue = ref(new Set<string>(['other']));
    const queueBefore = groupUpdateQueue.value;

    prunePendingActionsState({
      now: 1000,
      containers: ref<Container[]>([web]),
      actionPending: ref(new Map<string, Container>([['c1', web]])),
      actionPendingStartTimes: ref(new Map<string, number>([['c1', 1000]])),
      actionPendingLifecycleModes: ref(new Map<string, 'presence' | 'update'>()),
      actionPendingLifecycleObserved: ref(new Set<string>()),
      groupUpdateQueue,
      pollTimeout: 30000,
      stopPendingActionsPolling: vi.fn(),
      resolveOperation: () => undefined,
    });

    expect(groupUpdateQueue.value).toBe(queueBefore);
    expect([...groupUpdateQueue.value]).toEqual(['other']);
  });
});

describe('useContainerActions mutants: container list watcher', () => {
  it('does not prune, and so keeps the poll timer, when no pending action is tracked', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });
    await composable.startContainer('web');
    expect(composable.actionPending.value.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    composable.actionPending.value.clear();
    containers.value = [web];
    await nextTick();

    expect(vi.getTimerCount()).toBe(1);
  });
});
