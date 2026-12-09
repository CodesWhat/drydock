/**
 * Module mocks for the useContainerActions mutation-testing specs. Kept free of any import of
 * the composable so a `vi.mock` factory can `import()` it without a circular load.
 */
import { computed, ref } from 'vue';

export const mocks = {
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
  confirmRequire: vi.fn(),
  getBackups: vi.fn(),
  rollback: vi.fn(),
  deleteContainer: vi.fn(),
  scanContainer: vi.fn(),
  refreshContainer: vi.fn(),
  getContainerUpdateOperations: vi.fn(),
  getContainerTriggersWithReasons: vi.fn(),
  runTrigger: vi.fn(),
  updateContainerPolicy: vi.fn(),
  restartContainer: vi.fn(),
  startContainer: vi.fn(),
  stopContainer: vi.fn(),
  updateContainer: vi.fn(),
  updateContainers: vi.fn(),
  cancelUpdateOperation: vi.fn(),
  previewContainer: vi.fn(),
  previewUpdateChain: vi.fn(),
  updateDependencyGroup: vi.fn(),
  loadServerFeatures: vi.fn(),
  containerActionsEnabled: ref(true),
};

export const confirmDialogModule = {
  useConfirmDialog: () => ({ require: mocks.confirmRequire }),
};

export const backupServiceModule = {
  getBackups: mocks.getBackups,
  rollback: mocks.rollback,
};

export const containerServiceModule = {
  deleteContainer: mocks.deleteContainer,
  scanContainer: mocks.scanContainer,
  refreshContainer: mocks.refreshContainer,
  getContainerUpdateOperations: mocks.getContainerUpdateOperations,
  getContainerTriggersWithReasons: mocks.getContainerTriggersWithReasons,
  runTrigger: mocks.runTrigger,
  updateContainerPolicy: mocks.updateContainerPolicy,
  previewUpdateChain: mocks.previewUpdateChain,
  updateDependencyGroup: mocks.updateDependencyGroup,
};

export const containerActionsServiceModule = {
  cancelUpdateOperation: mocks.cancelUpdateOperation,
  restartContainer: mocks.restartContainer,
  startContainer: mocks.startContainer,
  stopContainer: mocks.stopContainer,
  updateContainer: mocks.updateContainer,
  updateContainers: mocks.updateContainers,
};

export const previewServiceModule = {
  previewContainer: mocks.previewContainer,
};

export const toastModule = {
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
    warning: mocks.toastWarning,
    toasts: { value: [] },
    addToast: vi.fn(),
    dismissToast: vi.fn(),
  }),
};

export const serverFeaturesModule = {
  useServerFeatures: () => ({
    featureFlags: computed(() => ({ containeractions: mocks.containerActionsEnabled.value })),
    containerActionsEnabled: computed(() => mocks.containerActionsEnabled.value),
    containerActionsDisabledReason: computed(
      () => 'Container actions disabled by server configuration',
    ),
    deleteEnabled: computed(() => true),
    loaded: computed(() => true),
    loading: computed(() => false),
    error: computed(() => null),
    loadServerFeatures: mocks.loadServerFeatures,
    isFeatureEnabled: (name: string) =>
      name.toLowerCase() === 'containeractions' ? mocks.containerActionsEnabled.value : false,
  }),
};

export const DISABLED_REASON = 'Container actions disabled by server configuration';

/** Call from `beforeEach` after `vi.resetAllMocks()`. */
export function installMockDefaults() {
  mocks.containerActionsEnabled.value = true;
  mocks.loadServerFeatures.mockResolvedValue(undefined);
  mocks.getBackups.mockResolvedValue([]);
  mocks.rollback.mockResolvedValue({});
  mocks.deleteContainer.mockResolvedValue({});
  mocks.scanContainer.mockResolvedValue({});
  mocks.refreshContainer.mockResolvedValue({});
  mocks.getContainerUpdateOperations.mockResolvedValue([]);
  mocks.getContainerTriggersWithReasons.mockResolvedValue({
    data: [],
    unassociatedTriggers: [],
    notificationSkips: [],
  });
  mocks.runTrigger.mockResolvedValue({});
  mocks.updateContainerPolicy.mockResolvedValue({});
  mocks.restartContainer.mockResolvedValue({});
  mocks.startContainer.mockResolvedValue({});
  mocks.stopContainer.mockResolvedValue({});
  mocks.updateContainer.mockResolvedValue({});
  mocks.updateContainers.mockImplementation(async (containerIds: string[]) => ({
    message: 'Container update requests processed',
    accepted: containerIds.map((containerId) => ({
      containerId,
      containerName: containerId,
      operationId: `op-${containerId}`,
    })),
    rejected: [],
  }));
  mocks.cancelUpdateOperation.mockResolvedValue(undefined);
  mocks.previewContainer.mockResolvedValue({});
}
