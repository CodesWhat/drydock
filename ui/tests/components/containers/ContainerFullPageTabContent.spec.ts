import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import type AppButton from '@/components/AppButton.vue';
import ContainerFullPageTabContent from '@/components/containers/ContainerFullPageTabContent.vue';
import type { ContainerComposeEnvTagPreview } from '@/services/preview';
import type { ApiContainerUpdateOperation } from '@/types/api';
import { expectContainerQuickLinks } from '../../helpers/containerQuickLinks';
import { seedOperation } from '../../helpers/operations';

type Trigger = {
  type: string;
  name: string;
  agent?: string;
  configuration?: Record<string, unknown>;
  resolvedState?: 'blocked' | 'manual' | 'auto';
};

type Backup = {
  id: string;
  imageName: string;
  imageTag: string;
  timestamp: string;
};

type UpdateOperation = ApiContainerUpdateOperation;

function makeContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-1',
    name: 'nginx',
    image: 'nginx:1.0',
    currentTag: '1.0',
    status: 'running',
    server: 'local',
    registry: 'hub',
    registryUrl: '',
    registryName: '',
    bouncer: 'clear',
    newTag: '1.1',
    updateKind: 'minor',
    includeTags: '',
    excludeTags: '',
    transformTags: '',
    triggerInclude: '',
    triggerExclude: '',
    noUpdateReason: '',
    releaseLink: '',
    details: {
      ports: [],
      volumes: [],
      env: [],
      labels: [],
      gpuVendors: undefined as string[] | undefined,
    },
    ...overrides,
  };
}

const selectedContainer = ref(makeContainer());
const activeDetailTab = ref('actions');
const selectedRuntimeOrigins = ref({ entrypoint: 'unknown', cmd: 'unknown' });
const selectedRuntimeDriftWarnings = ref<string[]>([]);
const selectedComposePaths = ref<string[]>([]);
const selectedLifecycleHooks = ref({
  preUpdate: '',
  postUpdate: '',
  timeoutLabel: '60000ms',
  preAbortBehavior: '',
});
const lifecycleHookTemplateVariables = ref<{ name: string; description: string }[]>([]);
const selectedAutoRollbackConfig = ref({
  enabledLabel: 'Disabled',
  windowLabel: '300000ms',
  intervalLabel: '10000ms',
});
const selectedImageMetadata = ref({
  architecture: '',
  os: '',
  digest: '',
  created: '',
});
const detailVulnerabilityLoading = ref(false);
const detailSbomLoading = ref(false);
const detailVulnerabilityError = ref<string | null>(null);
const vulnerabilitySummary = ref({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
});
const vulnerabilityTotal = ref(0);
const vulnerabilityPreview = ref<{ id: string; severity: string }[]>([]);
const selectedSbomFormat = ref('spdx-json');
const detailSbomError = ref<string | null>(null);
const sbomDocument = ref<Record<string, unknown> | null>(null);
const sbomComponentCount = ref<number | null>(null);
const sbomGeneratedAt = ref<string | null>(null);
const containerAutoFetchInterval = ref(0);
const containerLogRef = ref<HTMLElement | null>(null);
const containerScrollBlocked = ref(false);
const previewLoading = ref(false);
const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
const isContainerUpdateInProgress = vi.fn(() => false);
const isContainerUpdateQueued = vi.fn(() => false);
const policyInProgress = ref<string | null>(null);
const snoozeDateInput = ref('');
const selectedSnoozeUntil = ref<string | null>(null);
const selectedSkipTags = ref<string[]>([]);
const selectedSkipDigests = ref<string[]>([]);
const selectedUpdatePolicy = ref<Record<string, unknown>>({});
const selectedHasMaturityPolicy = ref(true);
const selectedMaturityMode = ref<'all' | 'mature'>('mature');
const selectedMaturityMinAgeDays = ref(7);
const maturityModeInput = ref<'all' | 'mature'>('all');
const maturityMinAgeDaysInput = ref(7);
const maturitySkipReleasesInput = ref(0);
const maturityReleaseFallbackDaysInput = ref(0);
const policyMessage = ref<string | null>(null);
const policyError = ref<string | null>(null);
const detailPreview = ref<Record<string, unknown> | null>(null);
const detailComposePreview = ref<{
  files: string[];
  service?: string;
  writableFile?: string;
  willWrite?: boolean;
  patch?: string;
  envTag?: ContainerComposeEnvTagPreview;
} | null>(null);
const previewError = ref<string | null>(null);
const previewErrorAction = ref<{ label: string; href: '/registries' | '/triggers' } | null>(null);
const triggersLoading = ref(false);
const detailTriggers = ref<Trigger[]>([]);
type UnassociatedTrigger = Trigger & { id: string; reason: string };
const unassociatedTriggers = ref<UnassociatedTrigger[]>([]);
const notificationSkips = ref<Array<{ trigger: string; reason: string; at: string }>>([]);
const triggerRunInProgress = ref<string | null>(null);
const triggerMessage = ref<string | null>(null);
const triggerError = ref<string | null>(null);
const backupsLoading = ref(false);
const detailBackups = ref<Backup[]>([]);
const rollbackInProgress = ref<string | null>(null);
const rollbackMessage = ref<string | null>(null);
const rollbackError = ref<string | null>(null);
const updateOperationsLoading = ref(false);
const detailUpdateOperations = ref<UpdateOperation[]>([]);
const updateOperationsError = ref<string | null>(null);

const mockLoadDetailSecurityData = vi.fn();
const mockLoadDetailSbom = vi.fn();
const mockRevealContainerEnv = vi.fn();
const mockGetContainerLogs = vi.fn(() => []);
const mockContainerHandleLogScroll = vi.fn();
const mockContainerResumeAutoScroll = vi.fn();
const mockRunContainerPreview = vi.fn();
const mockSkipCurrentForSelected = vi.fn();
const mockSnoozeSelected = vi.fn();
const mockSnoozeSelectedUntilDate = vi.fn();
const mockUnsnoozeSelected = vi.fn();
const mockClearSkipsSelected = vi.fn();
const mockSetMaturityPolicySelected = vi.fn();
const mockClearMaturityPolicySelected = vi.fn();
const mockClearPolicySelected = vi.fn();
const mockRevertPolicySelected = vi.fn();
const selectedPolicyOverrideFields = ref(
  new Set(['maturityMode', 'maturityMinAgeDays', 'skipTags', 'skipDigests']),
);
const selectedPolicyOverriddenFields = ref(new Set(['maturityMode', 'skipTags']));
const selectedPolicyGroupFields = ref(new Set<string>());
const selectedPolicyGroupName = ref<string | undefined>(undefined);
const mockRemoveSkipTagSelected = vi.fn();
const mockRemoveSkipDigestSelected = vi.fn();
const mockGetTriggerKey = vi.fn((trigger: Trigger) => `${trigger.type}.${trigger.name}`);
const mockRunAssociatedTrigger = vi.fn();
const mockConfirmRollback = vi.fn();
const mockGetOperationStatusStyle = vi.fn(() => ({
  backgroundColor: 'var(--dd-bg-inset)',
  color: 'var(--dd-text)',
}));
const mockFormatOperationStatus = vi.fn((status: string) => `status:${status}`);
const mockFormatOperationPhase = vi.fn((phase: string) => `phase:${phase}`);
const mockFormatRollbackReason = vi.fn((reason: string) => `reason:${reason}`);
const mockScanContainer = vi.fn();
const mockRecheckContainer = vi.fn();
const mockRecheckingContainerId = ref<string | null>(null);
const mockConfirmUpdate = vi.fn();
const mockConfirmForceUpdate = vi.fn();
const updateMode = ref<'notify' | 'manual' | 'auto'>('manual');

const LOG_AUTO_FETCH_INTERVALS = [
  { value: 0, label: 'Paused' },
  { value: 5, label: '5s' },
];

vi.mock('@/services/container', () => ({
  revealContainerEnv: (...args: unknown[]) => mockRevealContainerEnv(...args),
}));

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    activeDetailTab,
    selectedRuntimeOrigins,
    runtimeOriginStyle: () => ({}),
    runtimeOriginLabel: () => 'unknown',
    selectedRuntimeDriftWarnings,
    selectedComposePaths,
    selectedLifecycleHooks,
    lifecycleHookTemplateVariables,
    selectedAutoRollbackConfig,
    selectedImageMetadata,
    formatTimestamp: (value: string) => value,
    detailVulnerabilityLoading,
    detailSbomLoading,
    loadDetailSecurityData: mockLoadDetailSecurityData,
    detailVulnerabilityError,
    vulnerabilitySummary,
    vulnerabilityTotal,
    vulnerabilityPreview,
    severityStyle: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
    normalizeSeverity: (severity: string) => severity,
    getVulnerabilityPackage: () => 'pkg',
    sbomEnabled: ref(true),
    selectedSbomFormat,
    loadDetailSbom: mockLoadDetailSbom,
    detailSbomError,
    sbomDocument,
    sbomComponentCount,
    sbomGeneratedAt,
    LOG_AUTO_FETCH_INTERVALS,
    containerAutoFetchInterval,
    getContainerLogs: mockGetContainerLogs,
    containerLogRef,
    containerHandleLogScroll: mockContainerHandleLogScroll,
    containerScrollBlocked,
    containerResumeAutoScroll: mockContainerResumeAutoScroll,
    previewLoading,
    runContainerPreview: mockRunContainerPreview,
    actionInProgress,
    isContainerUpdateInProgress,
    isContainerUpdateQueued,
    policyInProgress,
    skipCurrentForSelected: mockSkipCurrentForSelected,
    snoozeSelected: mockSnoozeSelected,
    snoozeDateInput,
    snoozeSelectedUntilDate: mockSnoozeSelectedUntilDate,
    selectedSnoozeUntil,
    unsnoozeSelected: mockUnsnoozeSelected,
    selectedSkipTags,
    selectedSkipDigests,
    clearSkipsSelected: mockClearSkipsSelected,
    selectedUpdatePolicy,
    selectedHasMaturityPolicy,
    selectedMaturityMode,
    selectedMaturityMinAgeDays,
    maturityModeInput,
    maturityMinAgeDaysInput,
    maturitySkipReleasesInput,
    maturityReleaseFallbackDaysInput,
    setMaturityPolicySelected: mockSetMaturityPolicySelected,
    clearMaturityPolicySelected: mockClearMaturityPolicySelected,
    confirmClearPolicy: mockClearPolicySelected,
    revertPolicySelected: mockRevertPolicySelected,
    selectedPolicyOverrideFields,
    selectedPolicyGroupFields,
    selectedPolicyGroupName,
    selectedPolicyOverriddenFields,
    policyMessage,
    policyError,
    removeSkipTagSelected: mockRemoveSkipTagSelected,
    removeSkipDigestSelected: mockRemoveSkipDigestSelected,
    detailPreview,
    detailComposePreview,
    previewError,
    previewErrorAction,
    triggersLoading,
    detailTriggers,
    unassociatedTriggers,
    notificationSkips,
    getTriggerKey: mockGetTriggerKey,
    triggerRunInProgress,
    runAssociatedTrigger: mockRunAssociatedTrigger,
    triggerMessage,
    triggerError,
    backupsLoading,
    detailBackups,
    rollbackInProgress,
    confirmRollback: mockConfirmRollback,
    rollbackMessage,
    rollbackError,
    updateOperationsLoading,
    detailUpdateOperations,
    getOperationStatusStyle: mockGetOperationStatusStyle,
    formatOperationStatus: mockFormatOperationStatus,
    formatOperationPhase: mockFormatOperationPhase,
    formatRollbackReason: mockFormatRollbackReason,
    updateOperationsError,
    recheckContainer: mockRecheckContainer,
    recheckingContainerId: mockRecheckingContainerId,
    scanContainer: mockScanContainer,
    confirmUpdate: mockConfirmUpdate,
    confirmForceUpdate: mockConfirmForceUpdate,
    updateMode,
    registryColorBg: () => 'var(--dd-bg-inset)',
    registryColorText: () => 'var(--dd-text)',
    registryLabel: () => 'Docker Hub',
    updateKindColor: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
  }),
}));

function resetState() {
  selectedContainer.value = makeContainer();
  activeDetailTab.value = 'actions';
  selectedRuntimeOrigins.value = { entrypoint: 'unknown', cmd: 'unknown' };
  selectedRuntimeDriftWarnings.value = [];
  selectedComposePaths.value = [];
  selectedLifecycleHooks.value = {
    preUpdate: '',
    postUpdate: '',
    timeoutLabel: '60000ms',
    preAbortBehavior: '',
  };
  lifecycleHookTemplateVariables.value = [];
  selectedAutoRollbackConfig.value = {
    enabledLabel: 'Disabled',
    windowLabel: '300000ms',
    intervalLabel: '10000ms',
  };
  selectedImageMetadata.value = {
    architecture: '',
    os: '',
    digest: '',
    created: '',
  };
  detailVulnerabilityLoading.value = false;
  detailSbomLoading.value = false;
  detailVulnerabilityError.value = null;
  vulnerabilitySummary.value = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
  };
  vulnerabilityTotal.value = 0;
  vulnerabilityPreview.value = [];
  selectedSbomFormat.value = 'spdx-json';
  detailSbomError.value = null;
  sbomDocument.value = null;
  sbomComponentCount.value = null;
  sbomGeneratedAt.value = null;
  containerAutoFetchInterval.value = 0;
  containerLogRef.value = null;
  containerScrollBlocked.value = false;
  previewLoading.value = false;
  actionInProgress.value = new Map();
  isContainerUpdateInProgress.mockReturnValue(false);
  isContainerUpdateQueued.mockReturnValue(false);
  policyInProgress.value = null;
  snoozeDateInput.value = '';
  selectedSnoozeUntil.value = null;
  selectedSkipTags.value = [];
  selectedSkipDigests.value = [];
  selectedUpdatePolicy.value = {};
  selectedHasMaturityPolicy.value = true;
  selectedMaturityMode.value = 'mature';
  selectedMaturityMinAgeDays.value = 7;
  maturityModeInput.value = 'all';
  maturityMinAgeDaysInput.value = 7;
  maturitySkipReleasesInput.value = 0;
  maturityReleaseFallbackDaysInput.value = 0;
  policyMessage.value = null;
  policyError.value = null;
  detailPreview.value = null;
  detailComposePreview.value = null;
  previewError.value = null;
  previewErrorAction.value = null;
  triggersLoading.value = false;
  detailTriggers.value = [];
  unassociatedTriggers.value = [];
  notificationSkips.value = [];
  triggerRunInProgress.value = null;
  triggerMessage.value = null;
  triggerError.value = null;
  backupsLoading.value = false;
  detailBackups.value = [];
  rollbackInProgress.value = null;
  rollbackMessage.value = null;
  rollbackError.value = null;
  updateOperationsLoading.value = false;
  detailUpdateOperations.value = [];
  updateOperationsError.value = null;

  mockLoadDetailSecurityData.mockReset();
  mockLoadDetailSbom.mockReset();
  mockRevealContainerEnv.mockReset();
  mockGetContainerLogs.mockReset();
  mockContainerHandleLogScroll.mockReset();
  mockContainerResumeAutoScroll.mockReset();
  mockRunContainerPreview.mockReset();
  mockSkipCurrentForSelected.mockReset();
  mockSnoozeSelected.mockReset();
  mockSnoozeSelectedUntilDate.mockReset();
  mockUnsnoozeSelected.mockReset();
  mockClearSkipsSelected.mockReset();
  mockSetMaturityPolicySelected.mockReset();
  mockClearMaturityPolicySelected.mockReset();
  mockClearPolicySelected.mockReset();
  mockRevertPolicySelected.mockReset();
  selectedPolicyOverrideFields.value = new Set([
    'maturityMode',
    'maturityMinAgeDays',
    'skipTags',
    'skipDigests',
  ]);
  selectedPolicyOverriddenFields.value = new Set(['maturityMode', 'skipTags']);
  selectedPolicyGroupFields.value = new Set();
  selectedPolicyGroupName.value = undefined;
  mockRemoveSkipTagSelected.mockReset();
  mockRemoveSkipDigestSelected.mockReset();
  mockGetTriggerKey.mockClear();
  mockRunAssociatedTrigger.mockReset();
  mockConfirmRollback.mockReset();
  mockGetOperationStatusStyle.mockClear();
  mockFormatOperationStatus.mockClear();
  mockFormatOperationPhase.mockClear();
  mockFormatRollbackReason.mockClear();
  mockScanContainer.mockReset();
  mockRecheckContainer.mockReset();
  mockRecheckingContainerId.value = null;
  mockConfirmUpdate.mockReset();
  mockConfirmForceUpdate.mockReset();
}

function mountComponent() {
  return mount(ContainerFullPageTabContent, {
    global: {
      stubs: {
        ContainerLogs: {
          template:
            '<div data-test="container-logs-stub" :data-id="containerId" :data-name="containerName" :data-compact="compact ? `true` : `false`">{{ containerName }}</div>',
          props: ['containerId', 'containerName', 'compact'],
        },
        AppIcon: {
          template: '<span class="app-icon-stub" />',
          props: ['name', 'size'],
        },
        LabelOverridesPanel: {
          props: ['containerId'],
          template: '<div data-test="label-overrides-panel-stub" :data-id="containerId" />',
        },
        UpdateStatusPanel: {
          props: ['container', 'mode', 'hasActiveOperationBadge'],
          emits: ['update', 'open-tab'],
          template:
            '<div data-test="update-status-panel-stub" :data-mode="mode" :data-active-badge="String(Boolean(hasActiveOperationBadge))" />',
        },
      },
    },
  });
}

function findButtonByText(wrapper: ReturnType<typeof mountComponent>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().includes(text));
}

let pinia: ReturnType<typeof createPinia>;

describe('ContainerFullPageTabContent', () => {
  it('shows only the selected container’s documentation link in overview', async () => {
    activeDetailTab.value = 'overview';
    const documentationUrl = 'https://docs.example.com/nginx';
    selectedContainer.value = makeContainer({ links: { doc: documentationUrl } });
    const wrapper = mountComponent();

    expect(wrapper.get('a[data-test="doc-link"]').attributes('href')).toBe(documentationUrl);

    selectedContainer.value = makeContainer({ id: 'container-2' });
    await nextTick();

    expect(wrapper.find('[data-test="doc-link"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows assigned GPU vendors without counts in overview', () => {
    activeDetailTab.value = 'overview';
    const container = makeContainer();
    selectedContainer.value = {
      ...container,
      details: { ...container.details, gpuVendors: ['AMD', 'NVIDIA'] },
    };
    const wrapper = mountComponent();
    const section = wrapper.get('[data-test="gpu-requests"]');
    expect(section.text()).toContain('AMD, NVIDIA');
    expect(section.text()).not.toMatch(/\d/);
    wrapper.unmount();
  });

  it.each([{ gpuVendors: undefined }, { gpuVendors: [] }])(
    'hides GPU requests when vendors are absent: %j',
    ({ gpuVendors }) => {
      activeDetailTab.value = 'overview';
      const container = makeContainer();
      selectedContainer.value = { ...container, details: { ...container.details, gpuVendors } };
      const wrapper = mountComponent();
      expect(wrapper.find('[data-test="gpu-requests"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('localizes live uptime without changing its timestamp or starting an action', async () => {
    const originalLocale = i18n.global.locale.value;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T17:00:00Z'));
    i18n.global.locale.value = 'en';
    const startedAt = new Date(Date.now() - 59_000).toISOString();
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      details: { ports: [], volumes: [], env: [], labels: [], startedAt },
    });
    const container = selectedContainer.value;
    const wrapper = mountComponent();
    try {
      const value = wrapper.findAll('.font-mono').find((node) => node.text() === 'Up 59s');
      expect(value).toBeDefined();
      const initialTimers = vi.getTimerCount();
      i18n.global.locale.value = 'fr';
      await nextTick();
      expect(value!.text()).toBe('Actif depuis 59s');
      expect(vi.getTimerCount()).toBe(initialTimers);
      await vi.advanceTimersByTimeAsync(1000);
      expect(value!.text()).toBe('Actif depuis 1min');
      i18n.global.locale.value = 'ar';
      await nextTick();
      expect(value!.text()).toBe('يعمل منذ 1 د');
      expect(selectedContainer.value).toBe(container);
      expect(selectedContainer.value.details).toMatchObject({ startedAt });
      expect(mockRunContainerPreview).not.toHaveBeenCalled();
      expect(mockConfirmUpdate).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      i18n.global.locale.value = originalLocale;
      const remainingTimers = vi.getTimerCount();
      vi.useRealTimers();
      expect(remainingTimers).toBe(0);
    }
  });
  it.each([
    ['image', -300_000, '5m', '5min'],
    ['metadata', -90 * 86_400_000, '2 months', '2\u00a0mois'],
    ['image', 60_000, 'now', 'maintenant'],
  ] as const)(
    'localizes image age from %s at offset %s without refetching',
    async (source, offset, english, french) => {
      const originalLocale = i18n.global.locale.value;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-16T16:00:00Z'));
      i18n.global.locale.value = 'en';
      const timestamp = new Date(Date.now() + offset).toISOString();
      activeDetailTab.value = 'overview';
      selectedContainer.value = makeContainer({
        imageCreated: source === 'image' ? timestamp : undefined,
      });
      if (source === 'metadata') selectedImageMetadata.value.created = timestamp;
      const container = selectedContainer.value;
      const wrapper = mountComponent();
      try {
        const row = wrapper.find('[data-test="container-image-age-detail"]');
        expect(row.find('.font-mono').text()).toBe(english);
        const originalTimestamp = row.find('.truncate').text();
        i18n.global.locale.value = 'fr';
        await nextTick();
        expect(row.find('.font-mono').text()).toBe(french);
        expect(row.find('.truncate').text()).toBe(originalTimestamp);
        expect(selectedContainer.value).toBe(container);
        expect(mockRunContainerPreview).not.toHaveBeenCalled();
        expect(mockConfirmUpdate).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
        i18n.global.locale.value = originalLocale;
        vi.useRealTimers();
      }
    },
  );

  afterEach(() => {
    resetState();
    updateMode.value = 'manual';
  });

  it('replaces the legacy eligibility stack with the update status panel', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      updateEligibility: {
        eligible: true,
        blockers: [],
        evaluatedAt: '2026-07-12T00:00:00.000Z',
      },
    });

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="update-status-panel-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="eligibility-badge-full"]').exists()).toBe(false);
  });

  it('flags the update status panel as active only when the operations store holds an operation', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer();

    expect(
      mountComponent()
        .find('[data-test="update-status-panel-stub"]')
        .attributes('data-active-badge'),
    ).toBe('false');

    seedOperation(pinia, selectedContainer.value, { status: 'in-progress' });

    expect(
      mountComponent()
        .find('[data-test="update-status-panel-stub"]')
        .attributes('data-active-badge'),
    ).toBe('true');
  });

  it('renders a published port with no dd.port.label as a link with the raw port string as text', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      details: { ports: ['8080->80/tcp'], volumes: [], env: [], labels: [] },
    });

    const wrapper = mountComponent();
    const link = wrapper.get('[data-test="container-port-link"]');
    expect(link.text()).toBe('8080->80/tcp');
  });

  it('renders a published port with a matching dd.port.label as a link with the override label as text', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      portLabel: '80=Web UI',
      details: { ports: ['8080->80/tcp'], volumes: [], env: [], labels: [] },
    });

    const wrapper = mountComponent();
    const link = wrapper.get('[data-test="container-port-link"]');
    expect(link.text()).toBe('Web UI');
  });

  it('renders an unpublished/internal-only port as plain text with no link', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      details: { ports: ['443/tcp'], volumes: [], env: [], labels: [] },
    });

    const wrapper = mountComponent();
    expect(wrapper.find('[data-test="container-port-link"]').exists()).toBe(false);
    const text = wrapper.get('[data-test="container-port-text"]');
    expect(text.text()).toBe('443/tcp');
  });

  it('does not render managed update actions in notify mode', () => {
    activeDetailTab.value = 'actions';
    updateMode.value = 'notify';
    selectedContainer.value = makeContainer({ newTag: '1.2.3', bouncer: 'blocked' });

    const wrapper = mountComponent();
    const actionLabels = wrapper.findAll('button').map((button) => button.text().trim());

    expect(actionLabels).not.toContain('Update now');
    expect(actionLabels).not.toContain('Force update');
    expect(actionLabels).not.toContain('Blocked');
  });

  it('disables docker trigger runs but keeps notification trigger runs enabled in notify mode', () => {
    activeDetailTab.value = 'actions';
    updateMode.value = 'notify';
    detailTriggers.value = [
      { type: 'docker', name: 'local' },
      { type: 'slack', name: 'ops' },
    ];

    const wrapper = mountComponent();

    expect(
      wrapper.get('[data-trigger-key="docker.local"] button').attributes('disabled'),
    ).toBeDefined();
    expect(
      wrapper.get('[data-trigger-key="slack.ops"] button').attributes('disabled'),
    ).toBeUndefined();
  });

  it('disables portainer trigger runs in notify mode and keeps notification runs enabled', () => {
    activeDetailTab.value = 'actions';
    updateMode.value = 'notify';
    detailTriggers.value = [
      { type: 'portainer', name: 'prod' },
      { type: 'slack', name: 'ops' },
    ];

    const wrapper = mountComponent();

    expect(
      wrapper.get('[data-trigger-key="portainer.prod"] button').attributes('disabled'),
    ).toBeDefined();
    expect(
      wrapper.get('[data-trigger-key="slack.ops"] button').attributes('disabled'),
    ).toBeUndefined();
  });

  it('marks a portainer dry-run action as preview-only', () => {
    detailTriggers.value = [{ type: 'portainer', name: 'prod', configuration: { dryrun: true } }];

    const wrapper = mountComponent();
    expect(wrapper.get('[data-test="dry-run-update-action"]').text()).toContain('Preview only');
    expect(wrapper.get('[data-test="dry-run-trigger-condition"]').text()).toContain(
      'portainer.prod',
    );
  });

  it('does not treat false or string dry-run values as preview-only', () => {
    detailTriggers.value = [
      { type: 'portainer', name: 'a', configuration: { dryrun: false } },
      { type: 'docker', name: 'b', configuration: { dryrun: 'true' } },
    ];

    expect(mountComponent().find('[data-test="dry-run-update-action"]').exists()).toBe(false);
  });

  it('wires standard action buttons in the non-blocked update branch', async () => {
    snoozeDateInput.value = '2026-03-20';
    selectedSnoozeUntil.value = '2026-03-21T00:00:00Z';

    const wrapper = mountComponent();

    expect(findButtonByText(wrapper, 'Force update')).toBeUndefined();
    const updateNowButton = findButtonByText(wrapper, 'Update now');
    expect(updateNowButton).toBeDefined();

    await findButtonByText(wrapper, 'Preview update')?.trigger('click');
    await updateNowButton?.trigger('click');
    await findButtonByText(wrapper, 'Scan now')?.trigger('click');
    await findButtonByText(wrapper, 'Skip this update')?.trigger('click');
    await findButtonByText(wrapper, 'Snooze 1d')?.trigger('click');
    await findButtonByText(wrapper, 'Snooze 7d')?.trigger('click');
    await findButtonByText(wrapper, 'Snooze until')?.trigger('click');
    await findButtonByText(wrapper, 'Unsnooze')?.trigger('click');

    expect(mockRunContainerPreview).toHaveBeenCalledTimes(1);
    expect(mockConfirmUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
    expect(mockScanContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
    expect(mockSkipCurrentForSelected).toHaveBeenCalledTimes(1);
    expect(mockSnoozeSelected).toHaveBeenNthCalledWith(1, 1);
    expect(mockSnoozeSelected).toHaveBeenNthCalledWith(2, 7);
    expect(mockSnoozeSelectedUntilDate).toHaveBeenCalledTimes(1);
    expect(mockUnsnoozeSelected).toHaveBeenCalledTimes(1);
  });

  it('uses the force-update action branch for blocked containers', async () => {
    selectedContainer.value = makeContainer({ bouncer: 'blocked' });

    const wrapper = mountComponent();

    expect(findButtonByText(wrapper, 'Update now')).toBeUndefined();
    const forceUpdateButton = findButtonByText(wrapper, 'Force update');
    expect(forceUpdateButton).toBeDefined();

    await forceUpdateButton?.trigger('click');
    expect(mockConfirmForceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
  });

  it('wires maturity controls and renders mature-only policy summary', async () => {
    selectedHasMaturityPolicy.value = true;
    selectedMaturityMode.value = 'mature';
    selectedMaturityMinAgeDays.value = 14;
    maturityModeInput.value = 'mature';

    const wrapper = mountComponent();

    const maturityDaysInput = wrapper.find('input[type="number"]');
    await maturityDaysInput.setValue('21');
    expect(maturityMinAgeDaysInput.value).toBe(21);

    const applyMaturityButton = findButtonByText(wrapper, 'Apply maturity');
    const clearMaturityButton = findButtonByText(wrapper, 'Clear maturity');
    expect(applyMaturityButton).toBeDefined();
    expect(clearMaturityButton).toBeDefined();
    expect(clearMaturityButton?.attributes('disabled')).toBeUndefined();

    await applyMaturityButton?.trigger('click');
    await clearMaturityButton?.trigger('click');

    expect(mockSetMaturityPolicySelected).toHaveBeenCalledWith('mature');
    expect(mockClearMaturityPolicySelected).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Mature only (14d minimum)');
  });

  it('renders the allow-all maturity summary branch', () => {
    selectedHasMaturityPolicy.value = true;
    selectedMaturityMode.value = 'all';

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Allow all updates');
  });

  it('shows no-active-policy fallback and disables clear maturity when no maturity policy exists', () => {
    selectedHasMaturityPolicy.value = false;
    selectedSnoozeUntil.value = null;
    selectedSkipTags.value = [];
    selectedSkipDigests.value = [];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('No active update policy.');
    const clearMaturityButton = findButtonByText(wrapper, 'Clear maturity');
    expect(clearMaturityButton?.attributes('disabled')).toBeDefined();
  });

  it('renders skip entries and wires reset/removal handlers', async () => {
    selectedSkipTags.value = ['1.2.3'];
    selectedSkipDigests.value = ['sha256:abc'];
    selectedUpdatePolicy.value = { mode: 'mature' };

    const wrapper = mountComponent();

    await findButtonByText(wrapper, 'Clear skips')?.trigger('click');
    await findButtonByText(wrapper, 'Clear policy')?.trigger('click');

    expect(mockClearSkipsSelected).toHaveBeenCalledTimes(1);
    expect(mockClearPolicySelected).toHaveBeenCalledTimes(1);

    const tagLabel = wrapper.findAll('span').find((node) => node.text() === '1.2.3');
    const digestLabel = wrapper.findAll('span').find((node) => node.text() === 'sha256:abc');
    const tagRemoveButton = tagLabel?.element.parentElement?.querySelector('button');
    const digestRemoveButton = digestLabel?.element.parentElement?.querySelector('button');
    expect(tagRemoveButton).toBeTruthy();
    expect(digestRemoveButton).toBeTruthy();
    expect((tagRemoveButton as HTMLButtonElement).getAttribute('aria-label')).toBe('Remove skip');
    expect((digestRemoveButton as HTMLButtonElement).getAttribute('aria-label')).toBe(
      'Remove skip',
    );

    (tagRemoveButton as HTMLButtonElement).click();
    (digestRemoveButton as HTMLButtonElement).click();
    await nextTick();

    expect(mockRemoveSkipTagSelected).toHaveBeenCalledWith('1.2.3');
    expect(mockRemoveSkipDigestSelected).toHaveBeenCalledWith('sha256:abc');
  });

  it('uses plain policy reset buttons and prevents resets while a policy action is pending', async () => {
    activeDetailTab.value = 'actions';
    const fields = ['maturityMode', 'maturityMinAgeDays', 'skipTags', 'skipDigests'];
    selectedPolicyOverrideFields.value = new Set(fields);
    const wrapper = mountComponent();

    for (const field of fields) {
      const button = wrapper.findComponent<typeof AppButton>(
        `[data-test="policy-revert-${field}"]`,
      );
      expect(button.props('variant')).toBe('plain');
      await button.trigger('click');
    }
    expect(mockRevertPolicySelected.mock.calls).toEqual(fields.map((field) => [field]));

    policyInProgress.value = 'saving';
    await nextTick();
    for (const field of fields) {
      const button = wrapper.find(`[data-test="policy-revert-${field}"]`);
      expect(button.attributes('disabled')).toBeDefined();
      await button.trigger('click');
    }
    expect(mockRevertPolicySelected).toHaveBeenCalledTimes(fields.length);
    wrapper.unmount();
  });

  it('shows material override badges and wires field and whole-policy reverts', async () => {
    selectedSkipTags.value = ['ui-tag'];
    selectedSkipDigests.value = [];
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="policy-overridden-maturityMode"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="policy-overridden-maturityMinAgeDays"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="policy-overridden-skipTags"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="policy-overridden-skipDigests"]').exists()).toBe(false);

    await wrapper.find('[data-test="policy-revert-maturityMode"]').trigger('click');
    await wrapper.find('[data-test="policy-revert-all"]').trigger('click');

    expect(mockRevertPolicySelected).toHaveBeenNthCalledWith(1, 'maturityMode');
    expect(mockRevertPolicySelected).toHaveBeenNthCalledWith(2);
  });

  it('shows a text group chip naming the group only for fields the server attributed to it', async () => {
    selectedPolicyGroupName.value = 'payments';
    selectedPolicyGroupFields.value = new Set(['maturityMinAgeDays', 'skipDigests']);
    selectedSkipDigests.value = ['sha256:abc'];
    const wrapper = mountComponent();

    for (const field of ['maturityMinAgeDays', 'skipDigests']) {
      const chip = wrapper.find(`[data-test="policy-group-${field}"]`);
      expect(chip.exists()).toBe(true);
      expect(chip.text()).toBe('Group: payments');
    }
    expect(wrapper.find('[data-test="policy-group-maturityMode"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="policy-group-skipTags"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('renders no group chip when no group name came from the server', () => {
    selectedPolicyGroupFields.value = new Set(['maturityMode']);
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="policy-group-maturityMode"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('words the revert controls as reverting to the inherited policy', () => {
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="policy-revert-all"]').text()).toBe(
      'Revert to inherited policy',
    );
    wrapper.unmount();
  });

  it.each([
    [true, false],
    [false, true],
  ])('localizes preview booleans while running=%s and writing=%s', async (isRunning, willWrite) => {
    const originalLocale = i18n.global.locale.value;
    i18n.global.locale.value = 'en';
    detailPreview.value = {
      currentImage: 'nginx:1.0',
      newImage: 'nginx:1.1',
      updateKind: { kind: 'tag' },
      isRunning,
      networks: ['bridge'],
    };
    detailComposePreview.value = {
      files: ['/opt/stack/compose.yml'],
      service: 'web',
      writableFile: '/opt/stack/compose.yml',
      willWrite,
      patch: '@@ -1,3 +1,3 @@',
    };
    const wrapper = mountComponent();
    const valueFor = (labelKey: string) => {
      const row = wrapper
        .findAll('div.dd-text-muted')
        .find((element) => element.text().startsWith(i18n.global.t(labelKey)));
      expect(row).toBeDefined();
      return row?.find('span').text();
    };
    const runningKey = 'containerComponents.fullPageActions.runningLabel';
    const writingKey = 'containerComponents.fullPageActions.writesComposeFileLabel';

    try {
      expect(valueFor(runningKey)).toBe(isRunning ? 'yes' : 'no');
      expect(valueFor(writingKey)).toBe(willWrite ? 'yes' : 'no');

      i18n.global.locale.value = 'fr';
      await nextTick();
      expect(valueFor(runningKey)).toBe(isRunning ? 'oui' : 'non');
      expect(valueFor(writingKey)).toBe(willWrite ? 'oui' : 'non');
      expect(detailPreview.value?.isRunning).toBe(isRunning);
      expect(detailComposePreview.value?.willWrite).toBe(willWrite);
      expect(mockRunContainerPreview).not.toHaveBeenCalled();
      expect(mockConfirmUpdate).not.toHaveBeenCalled();
      expect(mockRunAssociatedTrigger).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      i18n.global.locale.value = originalLocale;
    }
  });

  it('renders the env-file tag change and its refusal in the compose preview', () => {
    detailPreview.value = { currentImage: 'app:1.0.0', newImage: 'app:1.1.0', isRunning: true };
    detailComposePreview.value = {
      files: ['/stack/compose.yml'],
      envTag: {
        ok: true,
        summary: 'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
        variable: 'TAG',
        envFile: '/stack/.env',
        currentValue: '1.0.0',
        nextValue: '1.1.0',
        services: ['app', 'migrate'],
      },
    };

    const wrapper = mountComponent();
    expect(wrapper.get('[data-test="compose-env-tag-summary"]').text()).toBe(
      'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
    );
    expect(wrapper.get('[data-test="compose-env-tag-services"]').text()).toBe('app, migrate');
    wrapper.unmount();

    detailComposePreview.value = {
      files: ['/stack/compose.yml'],
      envTag: { ok: false, code: 'env-file-drifted', reason: 'TAG changed.' },
    };
    const refused = mountComponent();
    expect(refused.get('[data-test="compose-env-tag-refusal"]').text()).toBe('TAG changed.');
  });

  it('renders detailed preview, trigger, backups, and operation history branches', async () => {
    detailPreview.value = {
      currentImage: 'nginx:1.0',
      newImage: 'nginx:1.1',
      updateKind: { kind: 'tag' },
      isRunning: true,
      networks: ['bridge'],
    };
    detailComposePreview.value = {
      files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
      service: 'web',
      writableFile: '/opt/stack/compose.yml',
      willWrite: false,
      patch: '@@ -1,3 +1,3 @@',
    };
    detailTriggers.value = [{ type: 'docker', name: 'deploy', agent: 'watchtower' }];
    detailBackups.value = [
      {
        id: 'backup-1',
        imageName: 'nginx',
        imageTag: '1.0',
        timestamp: '2026-03-11T00:00:00Z',
      },
    ];
    detailUpdateOperations.value = [
      {
        id: 'op-1',
        status: 'succeeded',
        phase: 'succeeded',
        fromVersion: '1.0',
        toVersion: '1.1',
        rollbackReason: 'manual',
        lastError: 'none',
        createdAt: '2026-03-10T00:00:00Z',
        updatedAt: '2026-03-11T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Compose files:');
    expect(wrapper.text()).toContain('/opt/stack/compose.yml, /opt/stack/compose.override.yml');
    expect(wrapper.text()).toContain('Writes compose file:');
    expect(wrapper.text()).toContain('Writes compose file: no');
    expect(wrapper.text()).toContain('Patch preview:');

    const runTriggerButton = findButtonByText(wrapper, 'Run');
    expect(runTriggerButton).toBeDefined();
    await runTriggerButton?.trigger('click');
    expect(mockRunAssociatedTrigger).toHaveBeenCalledWith(detailTriggers.value[0]);

    const rollbackLatestButton = findButtonByText(wrapper, 'Rollback latest');
    const rollbackSpecificButton = findButtonByText(wrapper, 'Use');
    expect(rollbackLatestButton).toBeDefined();
    expect(rollbackSpecificButton).toBeDefined();
    await rollbackLatestButton?.trigger('click');
    await rollbackSpecificButton?.trigger('click');
    expect(mockConfirmRollback).toHaveBeenCalledWith();
    expect(mockConfirmRollback).toHaveBeenCalledWith('backup-1');

    expect(wrapper.text()).toContain('status:succeeded');
    expect(wrapper.text()).toContain('phase:succeeded');
    expect(wrapper.text()).toContain('reason:manual');
  });

  it('shows the Auto badge on an associated trigger row that resolves to auto', () => {
    detailTriggers.value = [
      { type: 'docker', name: 'update', resolvedState: 'auto' },
      { type: 'docker', name: 'manual', resolvedState: 'manual' },
    ];

    const wrapper = mountComponent();
    const rows = wrapper.findAll('[data-trigger-key]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('Auto');
    expect(rows[1].text()).not.toContain('Auto');
  });

  it('marks a dry-run action as preview-only and explains the trigger condition', () => {
    detailTriggers.value = [{ type: 'docker', name: 'local', configuration: { dryrun: true } }];

    const wrapper = mountComponent();
    const action = wrapper.get('[data-test="dry-run-update-action"]');
    expect(action.text()).toContain('Preview only');
    expect(action.attributes('title')).toContain(
      'pull the new image but not replace the container',
    );
    expect(wrapper.get('[data-test="dry-run-trigger-condition"]').text()).toContain(
      'Action trigger docker.local is in dry-run mode',
    );
  });

  it('shows why an unassociated trigger does not apply to the container (DR-78)', () => {
    unassociatedTriggers.value = [
      {
        id: 'portainer.update',
        type: 'portainer',
        name: 'update',
        agent: 'watchtower',
        reason: 'structuralIncompatibility',
      } as UnassociatedTrigger,
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Unavailable triggers');
    const row = wrapper.get('[data-unassociated-trigger-key="portainer.update"]');
    expect(row.text()).toContain('portainer.update');
    expect(row.text()).toContain('watchtower');
    expect(row.text()).toContain("Compose project, service, or file doesn't match this container.");
    expect(wrapper.find('[data-unassociated-trigger-key="portainer.update"] button').exists()).toBe(
      false,
    );
  });

  it('lists the last skip reason per notification trigger in plain words (DR-85)', () => {
    notificationSkips.value = [
      { trigger: 'smtp.ops', reason: 'threshold-not-met', at: '2026-10-19T10:00:00.000Z' },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Notifications');
    const row = wrapper.get('[data-notification-skip-key="smtp.ops"]');
    expect(row.text()).toContain("Skipped: the update is below this trigger's threshold.");
    expect(row.attributes('title')).toBe('2026-10-19T10:00:00.000Z');
    expect(row.get('[data-test="notification-skip-at"]').text()).toBe(
      `Last skipped ${new Date('2026-10-19T10:00:00.000Z').toLocaleString()}`,
    );
  });

  it('renders no notification skip section when nothing was skipped (DR-85)', () => {
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="notification-skips"]').exists()).toBe(false);
  });

  it('renders action-tab status/error messages and running-state branches', () => {
    policyMessage.value = 'Policy saved';
    policyError.value = 'Policy failed';
    detailPreview.value = { error: 'Preview generation failed' };
    previewError.value = 'Preview API error';
    previewErrorAction.value = { label: 'Open registry settings', href: '/registries' };
    detailTriggers.value = [{ type: 'docker', name: 'deploy', agent: 'watchtower' }];
    triggerRunInProgress.value = 'docker.deploy';
    triggerMessage.value = 'Trigger started';
    triggerError.value = 'Trigger failed';
    detailBackups.value = [
      {
        id: 'backup-1',
        imageName: 'nginx',
        imageTag: '1.0',
        timestamp: '2026-03-11T00:00:00Z',
      },
    ];
    rollbackInProgress.value = 'latest';
    rollbackMessage.value = 'Rollback queued';
    rollbackError.value = 'Rollback failed';
    detailUpdateOperations.value = [
      {
        id: 'op-1',
        status: 'failed',
        phase: 'rollback-started',
        fromVersion: '1.0',
        toVersion: '1.1',
        rollbackReason: 'manual',
        lastError: 'boom',
        createdAt: '2026-03-10T00:00:00Z',
        updatedAt: '2026-03-11T00:00:00Z',
      },
    ];
    updateOperationsError.value = 'Operation feed unavailable';

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Policy saved');
    expect(wrapper.text()).toContain('Policy failed');
    expect(wrapper.text()).toContain('Preview generation failed');
    expect(wrapper.text()).toContain('Preview API error');
    const previewAction = wrapper.get('[data-test="preview-error-action"]');
    expect(previewAction.text()).toBe('Open registry settings');
    expect(previewAction.attributes('href')).toBe('/registries');
    expect(previewAction.classes()).toContain('min-h-11');
    expect(wrapper.text()).toContain('Running...');
    expect(wrapper.text()).toContain('Trigger started');
    expect(wrapper.text()).toContain('Trigger failed');
    expect(wrapper.text()).toContain('Rolling back...');
    expect(wrapper.text()).toContain('Rollback queued');
    expect(wrapper.text()).toContain('Rollback failed');
    expect(wrapper.text()).toContain('Operation feed unavailable');
  });

  it('renders preview and history fallback values for missing operation details', () => {
    detailPreview.value = {
      currentImage: '',
      newImage: '',
      updateKind: undefined,
      isRunning: false,
      networks: [],
    };
    detailComposePreview.value = {
      files: ['/opt/stack/compose.yml'],
      willWrite: true,
    };
    detailTriggers.value = [{ type: 'docker', name: 'deploy' }];
    detailBackups.value = [
      {
        id: 'backup-1',
        imageName: 'nginx',
        imageTag: '1.0',
        timestamp: '2026-03-11T00:00:00Z',
      },
    ];
    rollbackInProgress.value = 'backup-1';
    detailUpdateOperations.value = [
      {
        id: 'op-missing-from',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-03-12T00:00:00Z',
        toVersion: '2.0',
        createdAt: '2026-03-12T00:00:00Z',
      },
      {
        id: 'op-missing-to',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-03-12T00:00:00Z',
        fromVersion: '1.0',
        createdAt: '2026-03-12T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Current: -');
    expect(wrapper.text()).toContain('New: -');
    expect(wrapper.text()).toContain('unknown');
    expect(wrapper.text()).toContain('Running:');
    expect(wrapper.text()).toContain('Running: no');
    expect(wrapper.text()).toContain('Networks: -');
    expect(wrapper.text()).toContain('Compose file:');
    expect(wrapper.text()).toContain('Writes compose file:');
    expect(wrapper.text()).toContain('Writes compose file: yes');
    expect(wrapper.text()).toContain('Rolling...');
    expect(wrapper.text()).toContain('?');
    expect(wrapper.text()).toContain('2.0');
    expect(wrapper.text()).toContain('1.0');
    expect(wrapper.text()).not.toContain('Rollback reason:');
    expect(wrapper.text()).not.toContain('Last error:');
  });

  it('hides optional preview and operation rows when their data is absent', () => {
    detailPreview.value = {
      currentImage: 'nginx:1.0',
      newImage: 'nginx:1.1',
      updateKind: 'minor',
      isRunning: true,
      // no networks property on purpose
    };
    detailComposePreview.value = {
      files: [],
      // no willWrite/service/writableFile/patch on purpose
    };
    detailUpdateOperations.value = [
      {
        id: 'op-no-version',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-03-12T00:00:00Z',
        createdAt: '2026-03-12T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).not.toContain('Networks:');
    expect(wrapper.text()).not.toContain('Compose file:');
    expect(wrapper.text()).not.toContain('Writes compose file:');
    expect(wrapper.text()).not.toContain('Version:');
  });

  it('renders loading and empty-state branches across action-tab cards', async () => {
    previewLoading.value = true;
    triggersLoading.value = true;
    backupsLoading.value = true;
    updateOperationsLoading.value = true;

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Generating preview...');
    expect(wrapper.text()).toContain('Loading triggers...');
    expect(wrapper.text()).toContain('Loading backups...');
    expect(wrapper.text()).toContain('Loading operation history...');

    previewLoading.value = false;
    triggersLoading.value = false;
    backupsLoading.value = false;
    updateOperationsLoading.value = false;
    await nextTick();

    expect(wrapper.text()).toContain('Run a preview to inspect the planned update operations.');
    expect(wrapper.text()).toContain('No triggers associated with this container');
    expect(wrapper.text()).toContain('No backups available yet');
    expect(wrapper.text()).toContain('No update operations recorded yet');
    expect(findButtonByText(wrapper, 'Rollback latest')?.attributes('disabled')).toBeDefined();
  });

  it('renders overview rich-state branches and wires security refresh controls', async () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      releaseLink: 'https://example.com/releases/nginx',
      includeTags: '^v',
      excludeTags: 'beta',
      transformTags: 'stable',
      triggerInclude: 'prod',
      triggerExclude: 'dev',
      registryError: 'Registry warning',
      details: {
        ports: ['80:80'],
        volumes: ['/host/data:/data'],
        env: [],
        labels: [],
      },
    });
    selectedComposePaths.value = ['/stack/compose.yml', '/stack/compose.override.yml'];
    selectedRuntimeDriftWarnings.value = ['Entrypoint differs from desired config'];
    selectedLifecycleHooks.value = {
      preUpdate: 'echo pre',
      postUpdate: 'echo post',
      timeoutLabel: '120000ms',
      preAbortBehavior: 'Abort on pre-update failure',
    };
    lifecycleHookTemplateVariables.value = [{ name: '{{name}}', description: 'Container name' }];
    vulnerabilitySummary.value = { critical: 1, high: 1, medium: 0, low: 0, unknown: 0 };
    vulnerabilityTotal.value = 2;
    vulnerabilityPreview.value = [{ id: 'CVE-2026-0001', severity: 'high' }];
    sbomDocument.value = { bomFormat: 'spdx' };
    sbomComponentCount.value = 42;
    sbomGeneratedAt.value = '2026-03-13T00:00:00Z';

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Compose files');
    expect(wrapper.text()).toContain('#1');
    expect(wrapper.text()).toContain('/stack/compose.yml');
    expect(wrapper.text()).toContain('Latest:');
    expect(wrapper.find('[data-test="release-link"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('Registry warning');
    expect(wrapper.text()).toContain('Entrypoint differs from desired config');
    expect(wrapper.text()).toContain('Abort on pre-update failure');
    expect(wrapper.text()).toContain('{{name}}');
    expect(wrapper.text()).toContain('CVE-2026-0001');
    const vulnerabilityLabel = wrapper
      .findAll('.font-mono')
      .find((node) => node.text().includes('CVE-2026-0001'));
    const vulnerabilityRow = vulnerabilityLabel?.element.parentElement;
    expect(vulnerabilityRow?.classList.contains('items-start')).toBe(true);
    expect(vulnerabilityRow?.classList.contains('items-center')).toBe(false);
    expect(wrapper.text()).toContain('components:');
    expect(wrapper.text()).toContain('generated:');

    const refreshButton = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Refresh');
    const refreshSbomButton = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Refresh SBOM');
    expect(refreshButton).toBeDefined();
    expect(refreshSbomButton).toBeDefined();

    await refreshButton?.trigger('click');
    await refreshSbomButton?.trigger('click');
    expect(mockLoadDetailSecurityData).toHaveBeenCalledTimes(1);
    expect(mockLoadDetailSbom).toHaveBeenCalledTimes(1);
  });

  it('renders the standardized source, release, and registry quick-link group in full-page detail (#295)', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      sourceRepo: 'github.com/example/nginx',
      releaseLink: 'https://example.test/releases/nginx-1.1',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });

    const wrapper = mountComponent();
    const group = wrapper.get('[data-test="container-quick-links"]');
    expectContainerQuickLinks(group, 'registry.example.com');
  });

  it('renders overview fallback, loading, and error branches', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: undefined,
      noUpdateReason: 'No compatible tags found',
      releaseLink: '',
      details: {
        ports: [],
        volumes: [],
        env: [],
        labels: [],
      },
    });
    selectedComposePaths.value = [];
    selectedRuntimeDriftWarnings.value = [];
    selectedLifecycleHooks.value = {
      preUpdate: '',
      postUpdate: '',
      timeoutLabel: '60000ms',
      preAbortBehavior: '',
    };
    lifecycleHookTemplateVariables.value = [];
    detailVulnerabilityLoading.value = true;
    detailSbomLoading.value = true;

    const loadingWrapper = mountComponent();
    expect(loadingWrapper.text()).toContain('No ports exposed');
    expect(loadingWrapper.text()).toContain('No volumes mounted');
    expect(loadingWrapper.text()).toContain('Up to date');
    expect(loadingWrapper.text()).toContain('No compatible tags found');
    expect(loadingWrapper.text()).toContain('Not set');
    expect(loadingWrapper.text()).toContain('Loading vulnerability data...');
    expect(loadingWrapper.text()).toContain('Loading SBOM document...');

    detailVulnerabilityLoading.value = false;
    detailSbomLoading.value = false;
    detailVulnerabilityError.value = 'Vulnerability scan failed';
    detailSbomError.value = 'SBOM refresh failed';

    const errorWrapper = mountComponent();
    expect(errorWrapper.text()).toContain('Vulnerability scan failed');
    expect(errorWrapper.text()).toContain('SBOM refresh failed');
  });

  it('shows the rebuild-needed indicator only when baseImageUpdate is set', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: '1.2.3',
      updateKind: 'minor',
      baseImageUpdate: true,
    });
    const flagged = mountComponent();
    expect(flagged.get('[data-test="base-image-update-badge"]').text()).toContain(
      'Base image update, rebuild needed',
    );

    selectedContainer.value = makeContainer({
      newTag: '1.2.3',
      updateKind: 'minor',
      baseImageUpdate: false,
    });
    expect(mountComponent().find('[data-test="base-image-update-badge"]').exists()).toBe(false);

    selectedContainer.value = makeContainer({ newTag: '1.2.3', updateKind: 'minor' });
    expect(mountComponent().find('[data-test="base-image-update-badge"]').exists()).toBe(false);
  });

  it('shows pinned-tag insight as an informational latest row without replacing #325 status (#498)', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: undefined,
      updateKind: null,
      updateInsight: { tag: 'v2.0.0', kind: 'minor' },
    });

    const wrapper = mountComponent();

    expect(wrapper.get('[data-test="container-fullpage-insight-tag"]').text()).toBe('v2.0.0');
    expect(wrapper.get('[data-test="container-fullpage-insight-kind-badge"]').text()).toBe('Minor');
    expect(wrapper.find('[data-test="update-insight-badge"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="update-status-panel-stub"]').exists()).toBe(true);
    expect(wrapper.getComponent({ name: 'ContainerLinkActions' }).props('toTag')).toBe('v2.0.0');
  });

  it('falls back to the neutral Unknown label for an unrecognized updateKind instead of rendering nothing (#display-honesty)', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: '2.0.0',
      updateKind: 'bogus-kind' as unknown as string,
    });

    const wrapper = mountComponent();
    const text = wrapper.text();

    expect(text).toContain('Unknown');
    expect(text).not.toContain('bogus-kind');
  });

  it('shows floating tag badge in overview when tag precision is floating and digest watch is disabled', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: undefined,
      tagPrecision: 'floating',
      imageDigestWatch: false,
    });

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(true);
  });

  it('hides floating tag badge in overview when tag is specific or digest watch is enabled', async () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      newTag: undefined,
      tagPrecision: 'specific',
      imageDigestWatch: false,
    });

    const wrapper = mountComponent();
    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(false);

    selectedContainer.value = makeContainer({
      newTag: undefined,
      tagPrecision: 'floating',
      imageDigestWatch: true,
    });
    await nextTick();

    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(false);
  });

  it('renders logs tab with the real-time log viewer component', () => {
    activeDetailTab.value = 'logs';
    selectedContainer.value = makeContainer({ id: 'container-99', name: 'api' });

    const wrapper = mountComponent();
    const logsStub = wrapper.find('[data-test="container-logs-stub"]');
    expect(logsStub.exists()).toBe(true);
    expect(logsStub.attributes('data-id')).toBe('container-99');
    expect(logsStub.attributes('data-name')).toBe('api');
    expect(logsStub.attributes('data-compact')).toBe('false');
  });

  it('renders environment sensitive-value reveal flows including cache and hide', async () => {
    activeDetailTab.value = 'environment';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: ['/cache:/cache'],
        env: [
          { key: 'PATH', value: '/usr/local/bin', sensitive: false },
          { key: 'SECRET', value: '[REDACTED]', sensitive: true },
        ],
        labels: [],
      },
    });
    mockRevealContainerEnv.mockResolvedValueOnce({
      env: [{ key: 'SECRET', value: 'super-secret' }],
    });

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('/usr/local/bin');
    expect(wrapper.text()).toContain('\u2022\u2022\u2022\u2022\u2022');

    const secretRow = wrapper.findAll('.font-mono').find((node) => node.text().includes('SECRET'));
    const eyeButton = secretRow?.find('button');
    expect(eyeButton).toBeDefined();
    expect(eyeButton?.attributes('aria-label')).toBe('Reveal value');

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.text()).toContain('super-secret');
    expect(
      wrapper
        .findAll('.font-mono')
        .find((node) => node.text().includes('SECRET'))
        ?.find('button')
        .attributes('aria-label'),
    ).toBe('Hide value');
    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);

    await eyeButton?.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain('\u2022\u2022\u2022\u2022\u2022');

    await eyeButton?.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain('super-secret');
    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);
  });

  it('handles environment reveal fetch failure and keeps sensitive values masked', async () => {
    activeDetailTab.value = 'environment';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'TOKEN', value: '[REDACTED]', sensitive: true }],
        labels: [],
      },
    });
    mockRevealContainerEnv.mockRejectedValueOnce(new Error('reveal failed'));

    const wrapper = mountComponent();
    const tokenRow = wrapper.findAll('.font-mono').find((node) => node.text().includes('TOKEN'));
    const eyeButton = tokenRow?.find('button');
    expect(eyeButton).toBeDefined();

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    expect(wrapper.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);
  });

  it('shows the backend reveal error, then clears it on a successful retry', async () => {
    activeDetailTab.value = 'environment';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'TOKEN', value: '[REDACTED]', sensitive: true }],
        labels: [],
      },
    });
    mockRevealContainerEnv
      .mockRejectedValueOnce(new Error('agent too old to reveal'))
      .mockResolvedValueOnce({ env: [{ key: 'TOKEN', value: 'secret-1' }] });

    const wrapper = mountComponent();
    const findButton = () =>
      wrapper
        .findAll('.font-mono')
        .find((node) => node.text().includes('TOKEN'))
        ?.find('button');

    await findButton()?.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('agent too old to reveal');
    expect(wrapper.text()).not.toContain('secret-1');
    expect(findButton()?.attributes('disabled')).toBeUndefined();

    await findButton()?.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('agent too old to reveal');
    expect(wrapper.text()).toContain('secret-1');
  });

  it('mounts the label override panel for the selected container on the labels tab', () => {
    activeDetailTab.value = 'labels';
    selectedContainer.value = makeContainer();

    const panel = mountComponent().find('[data-test="label-overrides-panel-stub"]');

    expect(panel.exists()).toBe(true);
    expect(panel.attributes('data-id')).toBe(selectedContainer.value.id);
  });

  it('renders labels tab present and empty branches', async () => {
    activeDetailTab.value = 'labels';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [],
        labels: ['com.example.team=platform'],
      },
    });

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('com.example.team=platform');

    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [],
        labels: [],
      },
    });
    await nextTick();
    expect(wrapper.text()).toContain('No labels assigned');
  });

  it('shows softwareVersion row in overview when softwareVersion is set', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({ softwareVersion: '1.25.5' });

    const wrapper = mountComponent();

    const row = wrapper.find('[data-test="container-software-version-detail"]');
    expect(row.exists()).toBe(true);
    expect(row.text()).toContain('1.25.5');
  });

  it('hides softwareVersion row in overview when softwareVersion is absent', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer();

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="container-software-version-detail"]').exists()).toBe(false);
  });

  it('shows uptime row in overview when details.startedAt is set', () => {
    activeDetailTab.value = 'overview';
    const startedAt = new Date(Date.now() - 30_000).toISOString();
    selectedContainer.value = makeContainer({
      details: { ports: [], volumes: [], env: [], labels: [], startedAt },
    });

    const wrapper = mountComponent();

    const uptimeRow = wrapper
      .findAll('[data-test="container-full-page-tab-content"] div')
      .find((el) => el.text().includes('Uptime'));
    expect(uptimeRow).toBeDefined();
    expect(wrapper.text()).toContain('Up ');
  });

  it('hides uptime row in overview when details.startedAt is absent', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      details: { ports: [], volumes: [], env: [], labels: [] },
    });

    const wrapper = mountComponent();

    expect(wrapper.text()).not.toContain('Uptime');
  });

  it('renders overview single-compose and empty security/sbom fallback branches', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [],
        labels: [],
      },
    });
    selectedComposePaths.value = ['/stack/compose.yml'];
    detailVulnerabilityLoading.value = false;
    detailVulnerabilityError.value = null;
    vulnerabilityPreview.value = [];
    detailSbomLoading.value = false;
    detailSbomError.value = null;
    sbomDocument.value = null;

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('/stack/compose.yml');
    expect(wrapper.text()).not.toContain('#1');
    expect(wrapper.text()).toContain('No vulnerabilities reported for this container.');
    expect(wrapper.text()).toContain('SBOM document is not available yet.');
  });

  it('renders sbom document branch without optional component and generated fields', () => {
    activeDetailTab.value = 'overview';
    sbomDocument.value = { bomFormat: 'spdx' };
    sbomComponentCount.value = null;
    sbomGeneratedAt.value = null;

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('format:');
    expect(wrapper.text()).not.toContain('components:');
    expect(wrapper.text()).not.toContain('generated:');
  });

  it('renders environment empty-state branch when no env variables exist', () => {
    activeDetailTab.value = 'environment';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [],
        labels: [],
      },
    });

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('No environment variables configured');
  });

  it('handles reveal responses without env payload by keeping sensitive values masked', async () => {
    activeDetailTab.value = 'environment';
    selectedContainer.value = makeContainer({
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'SECRET', value: '[REDACTED]', sensitive: true }],
        labels: [],
      },
    });
    mockRevealContainerEnv.mockResolvedValueOnce({});

    const wrapper = mountComponent();
    const secretRow = wrapper.findAll('.font-mono').find((node) => node.text().includes('SECRET'));
    const eyeButton = secretRow?.find('button');
    expect(eyeButton).toBeDefined();

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    expect(wrapper.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);
  });

  it('updates select and input models for sbom, snooze date, and maturity mode controls', async () => {
    activeDetailTab.value = 'overview';
    const wrapper = mountComponent();

    const sbomSelect = wrapper
      .findAll('select')
      .find((select) => select.find('option[value="cyclonedx-json"]').exists());
    expect(sbomSelect).toBeDefined();
    await sbomSelect?.setValue('cyclonedx-json');
    expect(selectedSbomFormat.value).toBe('cyclonedx-json');

    activeDetailTab.value = 'actions';
    await nextTick();
    const snoozeInput = wrapper.find('input[type="date"]');
    expect(snoozeInput.exists()).toBe(true);
    await snoozeInput.setValue('2026-03-22');
    expect(snoozeDateInput.value).toBe('2026-03-22');

    const maturitySelect = wrapper
      .findAll('select')
      .find((select) => select.find('option[value="mature"]').exists());
    expect(maturitySelect).toBeDefined();
    await maturitySelect?.setValue('mature');
    expect(maturityModeInput.value).toBe('mature');
  });

  it('renders and clicks the Recheck for Updates button', async () => {
    const wrapper = mountComponent();
    const recheckButton = findButtonByText(wrapper, 'Recheck for updates');
    expect(recheckButton).toBeDefined();
    await recheckButton?.trigger('click');
    expect(mockRecheckContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
  });

  it('disables the Recheck for Updates button and shows Rechecking… label while recheck is in progress', () => {
    mockRecheckingContainerId.value = 'container-1';

    const wrapper = mountComponent();
    const recheckButton = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('Rechecking'));
    expect(recheckButton).toBeDefined();
    expect(recheckButton!.attributes('disabled')).toBeDefined();
    expect(recheckButton!.text()).toContain('Rechecking');
  });
});

describe('update buttons during a tracked update operation', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    activeDetailTab.value = 'actions';
    selectedContainer.value = makeContainer();
    actionInProgress.value = new Map();
    updateMode.value = 'manual';
  });

  afterEach(() => {
    isContainerUpdateInProgress.mockReturnValue(false);
    isContainerUpdateQueued.mockReturnValue(false);
  });

  it.each([
    ['in progress', isContainerUpdateInProgress],
    ['queued', isContainerUpdateQueued],
  ])('disables Update now while the update is %s', async (_state, predicate) => {
    const updateNow = () => findButtonByText(wrapper, 'Update now');
    const wrapper = mountComponent();
    expect(updateNow()!.attributes('disabled')).toBeUndefined();
    wrapper.unmount();

    predicate.mockReturnValue(true);
    const busy = mountComponent();
    expect(findButtonByText(busy, 'Update now')!.attributes('disabled')).toBeDefined();
    busy.unmount();
  });
});
