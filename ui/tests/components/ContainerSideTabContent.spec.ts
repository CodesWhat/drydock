import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import type AppButton from '@/components/AppButton.vue';
import ContainerSideTabContent from '@/components/containers/ContainerSideTabContent.vue';
import type { ContainerComposeEnvTagPreview } from '@/services/preview';
import type { ApiContainerUpdateOperation } from '@/types/api';
import type { Container } from '@/types/container';
import { expectContainerQuickLinks } from '../helpers/containerQuickLinks';
import { seedOperation } from '../helpers/operations';

const mockRevealContainerEnv = vi.fn();
const mockSetMaturityPolicySelected = vi.fn();
const mockClearMaturityPolicySelected = vi.fn();
const mockRemoveSkipTagSelected = vi.fn();
const mockRemoveSkipDigestSelected = vi.fn();
const mockRunAssociatedTrigger = vi.fn();
const mockConfirmRollback = vi.fn();

vi.mock('@/services/container', () => ({
  revealContainerEnv: (...args: unknown[]) => mockRevealContainerEnv(...args),
}));

function createSelectedContainer(): Container {
  return {
    id: 'container-1',
    identityKey: 'container-1',
    name: 'nginx',
    image: 'nginx',
    icon: 'docker',
    currentTag: 'latest',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'local',
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'PATH', value: '/usr/local/bin:/usr/bin', sensitive: false },
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'NODE_ENV', value: 'production', sensitive: false },
      ],
      labels: [],
    },
  };
}

const selectedContainer = ref(createSelectedContainer());
const activeDetailTab = ref('environment');
const selectedComposePaths = ref<string[]>([]);
const detailPreview = ref<Record<string, unknown> | null>(null);
const detailComposePreview = ref<{
  files: string[];
  service?: string;
  writableFile?: string;
  willWrite?: boolean;
  patch?: string;
  envTag?: ContainerComposeEnvTagPreview;
} | null>(null);
const selectedRuntimeDriftWarnings = ref<string[]>([]);
const selectedLifecycleHooks = ref({
  preUpdate: undefined as string | undefined,
  postUpdate: undefined as string | undefined,
  timeoutLabel: '60000ms (default)',
  preAbortBehavior: undefined as string | undefined,
});
const lifecycleHookTemplateVariables = ref<Array<{ name: string; description: string }>>([]);
const selectedImageMetadata = ref({
  architecture: undefined as string | undefined,
  os: undefined as string | undefined,
  digest: undefined as string | undefined,
  created: undefined as string | undefined,
});
const detailVulnerabilityLoading = ref(false);
const detailSbomLoading = ref(false);
const loadDetailSecurityData = vi.fn();
const detailVulnerabilityError = ref<string | null>(null);
const vulnerabilitySummary = ref({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
});
const vulnerabilityTotal = ref(0);
const vulnerabilityPreview = ref<Array<{ id: string; severity: string }>>([]);
const selectedSbomFormat = ref('spdx-json');
const loadDetailSbom = vi.fn();
const detailSbomError = ref<string | null>(null);
const sbomDocument = ref<Record<string, unknown> | null>(null);
const sbomComponentCount = ref<number | null>(0);
const sbomGeneratedAt = ref<string | null>(null);
const LOG_AUTO_FETCH_INTERVALS = [
  { value: 5, label: '5s' },
  { value: 15, label: '15s' },
  { value: 30, label: '30s' },
];
const containerAutoFetchInterval = ref(15);
const getContainerLogs = vi.fn<(containerName: string) => string[]>(() => []);
const containerHandleLogScroll = vi.fn();
const containerScrollBlocked = ref(false);
const containerResumeAutoScroll = vi.fn();
const previewLoading = ref(false);
const previewError = ref<string | null>(null);
const runContainerPreview = vi.fn();
const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
const isContainerUpdateInProgress = vi.fn(() => false);
const isContainerUpdateQueued = vi.fn(() => false);
const mockSkipCurrentForSelected = vi.fn();
const mockSnoozeSelected = vi.fn();
const mockSnoozeSelectedUntilDate = vi.fn();
const mockUnsnoozeSelected = vi.fn();
const policyInProgress = ref<string | null>(null);
const snoozeDateInput = ref('');
const selectedSnoozeUntil = ref<string | null>(null);
const selectedSkipTags = ref<string[]>([]);
const selectedSkipDigests = ref<string[]>([]);
const mockClearSkipsSelected = vi.fn();
const selectedUpdatePolicy = ref<Record<string, unknown>>({});
const selectedHasMaturityPolicy = ref(true);
const selectedMaturityMode = ref('mature');
const selectedMaturityMinAgeDays = ref(7);
const maturityModeInput = ref('all');
const maturityMinAgeDaysInput = ref(7);
const maturitySkipReleasesInput = ref(0);
const maturityReleaseFallbackDaysInput = ref(0);
const mockClearPolicySelected = vi.fn();
const mockRevertPolicySelected = vi.fn();
const selectedPolicyOverrideFields = ref(
  new Set(['maturityMode', 'maturityMinAgeDays', 'skipTags', 'skipDigests']),
);
const selectedPolicyOverriddenFields = ref(new Set(['maturityMode', 'skipTags']));
const selectedPolicyGroupFields = ref(new Set<string>());
const selectedPolicyGroupName = ref<string | undefined>(undefined);
const policyMessage = ref<string | null>(null);
const policyError = ref<string | null>(null);
const triggersLoading = ref(false);
const detailTriggers = ref<
  Array<{ type: string; name: string; agent?: string; configuration?: Record<string, unknown> }>
>([]);
const unassociatedTriggers = ref<
  Array<{ id: string; type: string; name: string; agent?: string; reason: string }>
>([]);
const notificationSkips = ref<Array<{ trigger: string; reason: string; at: string }>>([]);
const triggerRunInProgress = ref<string | null>(null);
const triggerMessage = ref<string | null>(null);
const triggerError = ref<string | null>(null);
const backupsLoading = ref(false);
const detailBackups = ref<
  Array<{ id: string; imageName: string; imageTag: string; timestamp: string }>
>([]);
const rollbackInProgress = ref<string | null>(null);
const rollbackMessage = ref<string | null>(null);
const rollbackError = ref<string | null>(null);
const updateOperationsLoading = ref(false);
const detailUpdateOperations = ref<ApiContainerUpdateOperation[]>([]);
const updateOperationsError = ref<string | null>(null);
const mockScanContainer = vi.fn();
const mockRecheckContainer = vi.fn();
const mockRecheckingContainerId = ref<string | null>(null);
const mockConfirmUpdate = vi.fn();
const mockConfirmForceUpdate = vi.fn();
const updateMode = ref<'notify' | 'manual' | 'auto'>('manual');

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    activeDetailTab,
    selectedRuntimeOrigins: ref({ entrypoint: 'unknown', cmd: 'unknown' }),
    runtimeOriginStyle: () => ({}),
    runtimeOriginLabel: () => '',
    selectedRuntimeDriftWarnings,
    selectedComposePaths,
    selectedLifecycleHooks,
    lifecycleHookTemplateVariables,
    selectedAutoRollbackConfig: ref({
      enabledLabel: 'Disabled (default)',
      windowLabel: '300000ms',
      intervalLabel: '10000ms',
    }),
    selectedImageMetadata,
    formatTimestamp: (v: string) => v,
    detailVulnerabilityLoading,
    detailSbomLoading,
    loadDetailSecurityData,
    detailVulnerabilityError,
    vulnerabilitySummary,
    vulnerabilityTotal,
    vulnerabilityPreview,
    severityStyle: () => ({}),
    normalizeSeverity: (s: string) => s,
    getVulnerabilityPackage: () => '',
    sbomEnabled: ref(true),
    selectedSbomFormat,
    loadDetailSbom,
    detailSbomError,
    sbomDocument,
    sbomComponentCount,
    sbomGeneratedAt,
    LOG_AUTO_FETCH_INTERVALS,
    containerAutoFetchInterval,
    getContainerLogs,
    containerLogRef: ref(null),
    containerHandleLogScroll,
    containerScrollBlocked,
    containerResumeAutoScroll,
    previewLoading,
    runContainerPreview,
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
    triggersLoading,
    detailTriggers,
    unassociatedTriggers,
    notificationSkips,
    getTriggerKey: (trigger: { type: string; name: string }) => `${trigger.type}.${trigger.name}`,
    triggerRunInProgress,
    runAssociatedTrigger: mockRunAssociatedTrigger,
    triggerMessage,
    triggerError,
    backupsLoading,
    detailBackups,
    rollbackInProgress,
    confirmRollback: mockConfirmRollback,
    rollbackToBackup: vi.fn(),
    rollbackMessage,
    rollbackError,
    updateOperationsLoading,
    detailUpdateOperations,
    getOperationStatusStyle: () => ({}),
    formatOperationStatus: (status: string) => status,
    formatOperationPhase: (phase: string) => phase,
    formatRollbackReason: (reason: string) => reason,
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

function mountComponent() {
  return mount(ContainerSideTabContent, {
    global: {
      stubs: {
        AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
        ContainerLogs: {
          props: ['containerId', 'containerName', 'compact'],
          template:
            '<div data-test="container-logs-stub" :data-id="containerId" :data-name="containerName" :data-compact="compact === undefined ? `false` : `true`">{{ containerName }}</div>',
        },
        ContainerStats: {
          props: ['containerId', 'compact'],
          template:
            '<div data-test="container-stats-stub" :data-id="containerId" :data-compact="compact === undefined ? `false` : `true`"></div>',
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
      directives: {
        tooltip: {},
      },
    },
  });
}

function findButtonByText(wrapper: ReturnType<typeof mountComponent>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().includes(text));
}

let pinia: ReturnType<typeof createPinia>;

describe('ContainerSideTabContent - Environment Variables', () => {
  it('shows only the selected container’s documentation link in overview', async () => {
    activeDetailTab.value = 'overview';
    const documentationUrl = 'https://docs.example.com/nginx';
    selectedContainer.value = { ...createSelectedContainer(), links: { doc: documentationUrl } };
    const wrapper = mountComponent();

    expect(wrapper.get('a[data-test="doc-link"]').attributes('href')).toBe(documentationUrl);

    selectedContainer.value = {
      ...createSelectedContainer(),
      id: 'container-2',
      identityKey: 'container-2',
    };
    await nextTick();

    expect(wrapper.find('[data-test="doc-link"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows assigned GPU vendors without counts in overview', () => {
    activeDetailTab.value = 'overview';
    const container = createSelectedContainer();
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
      const container = createSelectedContainer();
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
      selectedContainer.value = {
        ...createSelectedContainer(),
        imageCreated: source === 'image' ? timestamp : undefined,
      };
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
        expect(runContainerPreview).not.toHaveBeenCalled();
        expect(mockConfirmUpdate).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
        i18n.global.locale.value = originalLocale;
        vi.useRealTimers();
      }
    },
  );

  afterEach(() => {
    activeDetailTab.value = 'environment';
    selectedComposePaths.value = [];
    detailPreview.value = null;
    detailComposePreview.value = null;
    selectedContainer.value = createSelectedContainer();
    selectedRuntimeDriftWarnings.value = [];
    selectedLifecycleHooks.value = {
      preUpdate: undefined,
      postUpdate: undefined,
      timeoutLabel: '60000ms (default)',
      preAbortBehavior: undefined,
    };
    lifecycleHookTemplateVariables.value = [];
    selectedImageMetadata.value = {
      architecture: undefined,
      os: undefined,
      digest: undefined,
      created: undefined,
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
    sbomComponentCount.value = 0;
    sbomGeneratedAt.value = null;
    getContainerLogs.mockReset();
    getContainerLogs.mockReturnValue([]);
    containerAutoFetchInterval.value = 15;
    containerScrollBlocked.value = false;
    previewLoading.value = false;
    previewError.value = null;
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
    mockRevealContainerEnv.mockReset();
    mockSetMaturityPolicySelected.mockReset();
    mockClearMaturityPolicySelected.mockReset();
    mockRemoveSkipTagSelected.mockReset();
    mockRemoveSkipDigestSelected.mockReset();
    mockRunAssociatedTrigger.mockReset();
    mockConfirmRollback.mockReset();
    containerHandleLogScroll.mockReset();
    containerResumeAutoScroll.mockReset();
    runContainerPreview.mockReset();
    mockSkipCurrentForSelected.mockReset();
    mockSnoozeSelected.mockReset();
    mockSnoozeSelectedUntilDate.mockReset();
    mockUnsnoozeSelected.mockReset();
    mockClearSkipsSelected.mockReset();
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
    loadDetailSecurityData.mockReset();
    loadDetailSbom.mockReset();
    mockScanContainer.mockReset();
    mockRecheckContainer.mockReset();
    mockRecheckingContainerId.value = null;
    mockConfirmUpdate.mockReset();
    mockConfirmForceUpdate.mockReset();
    updateMode.value = 'manual';
  });

  it('replaces the legacy eligibility stack with the update status panel', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '1.2.3',
      updateEligibility: {
        eligible: true,
        blockers: [],
        evaluatedAt: '2026-07-12T00:00:00.000Z',
      },
    };

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="update-status-panel-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="eligibility-badge-full"]').exists()).toBe(false);
  });

  it('flags the update status panel as active only when the operations store holds an operation', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = createSelectedContainer();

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
    selectedContainer.value = {
      ...createSelectedContainer(),
      details: {
        ...createSelectedContainer().details,
        ports: ['8080->80/tcp'],
      },
    };

    const wrapper = mountComponent();
    const link = wrapper.get('[data-test="container-port-link"]');
    expect(link.text()).toBe('8080->80/tcp');
  });

  it('renders a published port with a matching dd.port.label as a link with the override label as text', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      portLabel: '80=Web UI',
      details: {
        ...createSelectedContainer().details,
        ports: ['8080->80/tcp'],
      },
    };

    const wrapper = mountComponent();
    const link = wrapper.get('[data-test="container-port-link"]');
    expect(link.text()).toBe('Web UI');
  });

  it('renders an unpublished/internal-only port as plain text with no link', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      details: {
        ...createSelectedContainer().details,
        ports: ['443/tcp'],
      },
    };

    const wrapper = mountComponent();
    expect(wrapper.find('[data-test="container-port-link"]').exists()).toBe(false);
    const text = wrapper.get('[data-test="container-port-text"]');
    expect(text.text()).toBe('443/tcp');
  });

  it('does not render managed update actions in notify mode', () => {
    activeDetailTab.value = 'actions';
    updateMode.value = 'notify';
    selectedContainer.value = { ...createSelectedContainer(), newTag: '1.2.3' };

    const wrapper = mountComponent();
    const actionLabels = wrapper.findAll('button').map((button) => button.text().trim());

    expect(actionLabels).not.toContain('Update now');
    expect(actionLabels).not.toContain('Force update');
    expect(actionLabels).not.toContain('Blocked');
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
    activeDetailTab.value = 'actions';
    updateMode.value = 'manual';
    selectedContainer.value = { ...createSelectedContainer(), newTag: '1.2.3' };
    detailTriggers.value = [{ type: 'portainer', name: 'prod', configuration: { dryrun: true } }];

    const wrapper = mountComponent();
    expect(wrapper.get('[data-test="dry-run-update-action"]').text()).toContain('Preview only');
    expect(wrapper.get('[data-test="dry-run-trigger-condition"]').text()).toContain(
      'portainer.prod',
    );
  });

  it('does not treat false or string dry-run values as preview-only', () => {
    activeDetailTab.value = 'actions';
    updateMode.value = 'manual';
    selectedContainer.value = { ...createSelectedContainer(), newTag: '1.2.3' };
    detailTriggers.value = [
      { type: 'portainer', name: 'a', configuration: { dryrun: false } },
      { type: 'docker', name: 'b', configuration: { dryrun: 'true' } },
    ];

    expect(mountComponent().find('[data-test="dry-run-update-action"]').exists()).toBe(false);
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

  it('displays non-sensitive env var values directly', () => {
    const wrapper = mountComponent();
    const envRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const pathRow = envRows.find((row) => row.text().includes('PATH'));
    expect(pathRow).toBeDefined();
    expect(pathRow?.text()).toContain('/usr/local/bin:/usr/bin');
  });

  it('masks sensitive env var values with dots', () => {
    const wrapper = mountComponent();
    const envRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const passwordRow = envRows.find((row) => row.text().includes('DB_PASSWORD'));
    expect(passwordRow).toBeDefined();
    expect(passwordRow?.text()).not.toContain('super-secret');
    expect(passwordRow?.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
  });

  it('reveals sensitive value on eye button click via async fetch', async () => {
    mockRevealContainerEnv.mockResolvedValueOnce({
      env: [
        { key: 'PATH', value: '/usr/local/bin:/usr/bin', sensitive: false },
        { key: 'DB_PASSWORD', value: 'super-secret', sensitive: true },
        { key: 'NODE_ENV', value: 'production', sensitive: false },
      ],
    });

    const wrapper = mountComponent();
    const envRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const passwordRow = envRows.find((row) => row.text().includes('DB_PASSWORD'));
    expect(passwordRow).toBeDefined();

    const eyeButton = passwordRow?.find('button');
    expect(eyeButton).toBeDefined();
    expect(eyeButton?.attributes('aria-label')).toBe('Reveal value');

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    const updatedRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const updatedPasswordRow = updatedRows.find((row) => row.text().includes('DB_PASSWORD'));
    expect(updatedPasswordRow?.text()).toContain('super-secret');
    expect(updatedPasswordRow?.find('button').attributes('aria-label')).toBe('Hide value');
    expect(mockRevealContainerEnv).toHaveBeenCalledWith('container-1');
  });

  it('re-masks sensitive value on second eye button click', async () => {
    mockRevealContainerEnv.mockResolvedValueOnce({
      env: [{ key: 'DB_PASSWORD', value: 'super-secret', sensitive: true }],
    });

    const wrapper = mountComponent();
    const envRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const passwordRow = envRows.find((row) => row.text().includes('DB_PASSWORD'));

    const eyeButton = passwordRow?.find('button');

    // Reveal
    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    // Re-mask
    await eyeButton?.trigger('click');
    await nextTick();

    const updatedRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const updatedPasswordRow = updatedRows.find((row) => row.text().includes('DB_PASSWORD'));
    expect(updatedPasswordRow?.text()).not.toContain('super-secret');
    expect(updatedPasswordRow?.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
  });

  it('uses the cached sensitive value when revealing again', async () => {
    mockRevealContainerEnv.mockResolvedValueOnce({
      env: [{ key: 'DB_PASSWORD', value: 'cached-secret', sensitive: true }],
    });

    const wrapper = mountComponent();
    const getPasswordRow = () =>
      wrapper
        .findAll('[data-test="container-side-tab-content"] .font-mono')
        .find((row) => row.text().includes('DB_PASSWORD'));
    const getEyeButton = () => getPasswordRow()?.find('button');

    await getEyeButton()?.trigger('click');
    await flushPromises();
    await nextTick();
    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);

    await getEyeButton()?.trigger('click');
    await nextTick();
    await getEyeButton()?.trigger('click');
    await nextTick();

    expect(mockRevealContainerEnv).toHaveBeenCalledTimes(1);
    expect(getPasswordRow()?.text()).toContain('cached-secret');
  });

  it('shows an error when revealing a sensitive value fails', async () => {
    mockRevealContainerEnv.mockRejectedValueOnce(new Error('fetch failed'));

    const wrapper = mountComponent();
    const envRows = wrapper.findAll('[data-test="container-side-tab-content"] .font-mono');
    const passwordRow = envRows.find((row) => row.text().includes('DB_PASSWORD'));
    const eyeButton = passwordRow?.find('button');

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    expect(wrapper.text()).toContain('fetch failed');
    expect(passwordRow?.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
  });

  it('shows empty-state copy when env vars and volumes are not configured', () => {
    const noDataContainer = createSelectedContainer();
    noDataContainer.details.env = [];
    noDataContainer.details.volumes = [];
    selectedContainer.value = noDataContainer;

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('No environment variables configured');
    expect(wrapper.text()).toContain('No volumes mounted');
  });

  it('shows mounted volumes in the environment tab', () => {
    const withVolumes = createSelectedContainer();
    withVolumes.details.volumes = ['/var/lib/data'];
    selectedContainer.value = withVolumes;

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('/var/lib/data');
  });

  it('shows detected compose paths in overview for multi-file stacks', async () => {
    activeDetailTab.value = 'overview';
    selectedComposePaths.value = ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Compose files');
    expect(wrapper.text()).toContain('/opt/stack/compose.yml');
    expect(wrapper.text()).toContain('/opt/stack/compose.override.yml');
  });

  it('shows image age in overview version details instead of browse columns', () => {
    activeDetailTab.value = 'overview';
    const withImageAge = createSelectedContainer();
    withImageAge.imageCreated = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    selectedContainer.value = withImageAge;

    const wrapper = mountComponent();
    const imageAgeDetail = wrapper.get('[data-test="container-image-age-detail"]');

    expect(imageAgeDetail.text()).toContain('Image age');
    expect(imageAgeDetail.text()).toContain('10d');
  });

  it('renders compose preview rows without dropping generic preview rows', async () => {
    activeDetailTab.value = 'actions';
    detailPreview.value = {
      currentImage: 'nginx:1.0',
      newImage: 'nginx:1.1',
      updateKind: 'tag',
      isRunning: true,
      networks: ['bridge'],
    };
    detailComposePreview.value = {
      files: ['/opt/stack/compose.yml'],
      service: 'web',
      willWrite: false,
      patch: '@@ -1,3 +1,3 @@',
    };

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Current:');
    expect(wrapper.text()).toContain('New:');
    expect(wrapper.text()).toContain('Compose file:');
    expect(wrapper.text()).toContain('/opt/stack/compose.yml');
    expect(wrapper.text()).toContain('Compose service:');
    expect(wrapper.text()).toContain('web');
    expect(wrapper.text()).toContain('Writes compose file:');
    expect(wrapper.text()).toContain('Writes compose file: no');
    expect(wrapper.text()).toContain('Running: yes');
    expect(wrapper.text()).toContain('Patch preview:');
    expect(wrapper.text()).toContain('@@ -1,3 +1,3 @@');
  });

  it('renders the env-file tag change and its refusal in the compose preview', async () => {
    activeDetailTab.value = 'actions';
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

  it('wires maturity policy action controls in actions tab', async () => {
    activeDetailTab.value = 'actions';

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('Maturity');
    expect(wrapper.text()).toContain('Apply maturity');

    const controls = wrapper.findAll('button');
    const applyButton = controls.find((button) => button.text().includes('Apply maturity'));
    const clearButton = controls.find((button) => button.text().includes('Clear maturity'));
    expect(applyButton).toBeDefined();
    expect(clearButton).toBeDefined();

    await applyButton?.trigger('click');
    expect(mockSetMaturityPolicySelected).toHaveBeenCalledWith('all');

    await clearButton?.trigger('click');
    expect(mockClearMaturityPolicySelected).toHaveBeenCalledTimes(1);
  });

  it('updates maturity inputs and applies the selected mode', async () => {
    activeDetailTab.value = 'actions';
    selectedMaturityMode.value = 'all';

    const wrapper = mountComponent();
    const maturityModeSelect = wrapper.find('select');
    const maturityAgeInput = wrapper.find('input[type="number"]');
    const applyButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Apply maturity'));

    await maturityModeSelect.setValue('mature');
    await maturityAgeInput.setValue('14');
    await applyButton?.trigger('click');

    expect(maturityModeInput.value).toBe('mature');
    expect(maturityMinAgeDaysInput.value).toBe(14);
    expect(mockSetMaturityPolicySelected).toHaveBeenCalledWith('mature');
    expect(wrapper.text()).toContain('Allow all updates');
  });

  it('shows no active policy summary when no maturity, snooze, or skips exist', () => {
    activeDetailTab.value = 'actions';
    selectedHasMaturityPolicy.value = false;
    selectedSnoozeUntil.value = null;
    selectedSkipTags.value = [];
    selectedSkipDigests.value = [];

    const wrapper = mountComponent();
    const clearButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Clear maturity'));

    expect(wrapper.text()).toContain('No active update policy.');
    expect(clearButton?.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).not.toContain('Maturity mode:');
  });

  it('renders snooze and skip summaries and wires remove actions', async () => {
    activeDetailTab.value = 'actions';
    selectedSnoozeUntil.value = '2026-03-12T14:30:00Z';
    selectedSkipTags.value = ['v1.2.3'];
    selectedSkipDigests.value = ['sha256:abc123'];

    const wrapper = mountComponent();
    const tagChip = wrapper.findAll('span').find((span) => span.text().includes('v1.2.3'));
    const digestChip = wrapper
      .findAll('span')
      .find((span) => span.text().includes('sha256:abc123'));

    expect(wrapper.text()).toContain('Snoozed until:');
    expect(wrapper.text()).toContain('2026-03-12T14:30:00Z');
    expect(wrapper.text()).toContain('Skipped tags:');
    expect(wrapper.text()).toContain('Skipped digests:');
    expect(tagChip?.find('button').attributes('aria-label')).toBe('Remove skip');
    expect(digestChip?.find('button').attributes('aria-label')).toBe('Remove skip');

    await tagChip?.find('button').trigger('click');
    await digestChip?.find('button').trigger('click');

    expect(mockRemoveSkipTagSelected).toHaveBeenCalledWith('v1.2.3');
    expect(mockRemoveSkipDigestSelected).toHaveBeenCalledWith('sha256:abc123');
  });

  it('renders preview loading and preview error states', async () => {
    activeDetailTab.value = 'actions';
    previewLoading.value = true;

    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('Generating preview...');

    previewLoading.value = false;
    detailPreview.value = { error: 'preview failed' };
    await nextTick();

    expect(wrapper.text()).toContain('preview failed');
  });

  it('renders trigger, backup, and update operation rows and wires actions', async () => {
    activeDetailTab.value = 'actions';
    detailTriggers.value = [{ type: 'cron', name: 'nightly', agent: 'watcher' }];
    detailBackups.value = [
      { id: 'backup-1', imageName: 'nginx', imageTag: '1.0', timestamp: '2026-01-01T00:00:00Z' },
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
        updatedAt: '2026-01-02T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();
    const runButton = wrapper.findAll('button').find((button) => button.text().includes('Run'));
    const useBackupButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Use'));

    expect(wrapper.text()).toContain('cron.nightly');
    expect(wrapper.text()).toContain('agent: watcher');
    expect(wrapper.text()).toContain('nginx:1.0');
    expect(wrapper.text()).toContain('op-1');
    expect(wrapper.text()).toContain('succeeded');
    expect(wrapper.text()).toContain('succeeded');
    expect(wrapper.text()).toContain('manual');

    await runButton?.trigger('click');
    await useBackupButton?.trigger('click');

    expect(mockRunAssociatedTrigger).toHaveBeenCalledWith(detailTriggers.value[0]);
    expect(mockConfirmRollback).toHaveBeenCalledWith('backup-1');
  });

  it('shows why an unassociated trigger does not apply to the container (DR-78)', () => {
    activeDetailTab.value = 'actions';
    unassociatedTriggers.value = [
      { id: 'docker.deploy', type: 'docker', name: 'deploy', reason: 'agentOwnership' },
      {
        id: 'slack.notify',
        type: 'slack',
        name: 'notify',
        agent: 'agent-2',
        reason: 'labelScope',
      },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Unavailable triggers');
    const dockerRow = wrapper.get('[data-unassociated-trigger-key="docker.deploy"]');
    expect(dockerRow.text()).toContain('docker.deploy');
    expect(dockerRow.text()).toContain('Belongs to a different agent than this container.');

    const slackRow = wrapper.get('[data-unassociated-trigger-key="slack.notify"]');
    expect(slackRow.text()).toContain('agent: agent-2');
    expect(slackRow.text()).toContain(
      "Excluded by this container's dd.action/dd.notification include or exclude labels.",
    );
    expect(wrapper.find('[data-unassociated-trigger-key="docker.deploy"] button').exists()).toBe(
      false,
    );
  });

  it('lists the last skip reason per notification trigger in plain words (DR-85)', () => {
    activeDetailTab.value = 'actions';
    notificationSkips.value = [
      { trigger: 'smtp.ops', reason: 'once-already-sent', at: '2026-10-19T10:00:00.000Z' },
      { trigger: 'slack.team', reason: 'digest-buffered', at: '2026-10-19T10:05:00.000Z' },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Notifications');
    const smtp = wrapper.get('[data-notification-skip-key="smtp.ops"]');
    expect(smtp.text()).toContain('smtp.ops');
    expect(smtp.text()).toContain('Skipped: already notified for this update.');
    expect(smtp.attributes('title')).toBe('2026-10-19T10:00:00.000Z');
    expect(smtp.get('[data-test="notification-skip-at"]').text()).toBe(
      `Last skipped ${new Date('2026-10-19T10:00:00.000Z').toLocaleString()}`,
    );
    expect(wrapper.get('[data-notification-skip-key="slack.team"]').text()).toContain(
      'Held for the next digest.',
    );
  });

  it('renders no notification skip section when nothing was skipped (DR-85)', () => {
    activeDetailTab.value = 'actions';

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="notification-skips"]').exists()).toBe(false);
  });

  it('renders populated overview rows for ports, volumes, runtime warnings, and hook variables', () => {
    activeDetailTab.value = 'overview';
    const withOverviewData = createSelectedContainer();
    withOverviewData.details.ports = ['80:80/tcp'];
    withOverviewData.details.volumes = ['/srv/data'];
    selectedContainer.value = withOverviewData;
    selectedRuntimeDriftWarnings.value = ['Entrypoint differs from expected runtime args'];
    selectedLifecycleHooks.value = {
      ...selectedLifecycleHooks.value,
      preAbortBehavior: 'Abort update when pre-update hook fails',
    };
    lifecycleHookTemplateVariables.value = [
      { name: '{{ .Container.Name }}', description: 'Container name at runtime' },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Ports');
    expect(wrapper.text()).toContain('80:80/tcp');
    expect(wrapper.text()).toContain('Volumes');
    expect(wrapper.text()).toContain('/srv/data');
    expect(wrapper.text()).toContain('Entrypoint differs from expected runtime args');
    expect(wrapper.text()).toContain('Abort update when pre-update hook fails');
    expect(wrapper.text()).toContain('{{ .Container.Name }}');
  });

  it('shows softwareVersion row in overview when softwareVersion is set', () => {
    activeDetailTab.value = 'overview';
    const withVersion = createSelectedContainer();
    withVersion.softwareVersion = '1.25.5';
    selectedContainer.value = withVersion;

    const wrapper = mountComponent();

    const row = wrapper.find('[data-test="container-software-version-side"]');
    expect(row.exists()).toBe(true);
    expect(row.text()).toContain('1.25.5');
  });

  it('hides softwareVersion row in overview when softwareVersion is absent', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = createSelectedContainer();

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="container-software-version-side"]').exists()).toBe(false);
  });

  it('refreshes security data and SBOM from overview controls', async () => {
    activeDetailTab.value = 'overview';
    vulnerabilityPreview.value = [{ id: 'CVE-2026-0001', severity: 'high' }];
    vulnerabilitySummary.value = { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 };
    vulnerabilityTotal.value = 1;

    const wrapper = mountComponent();
    const refreshButton = findButtonByText(wrapper, 'Refresh');
    const sbomButton = findButtonByText(wrapper, 'Refresh SBOM');
    const sbomSelect = wrapper.findAll('select')[0];

    await refreshButton?.trigger('click');
    await sbomSelect.setValue('cyclonedx-json');
    await sbomButton?.trigger('click');

    expect(wrapper.text()).toContain('CVE-2026-0001');
    const vulnerabilityLabel = wrapper
      .findAll('.font-mono')
      .find((node) => node.text().includes('CVE-2026-0001'));
    const vulnerabilityRow = vulnerabilityLabel?.element.parentElement;
    expect(vulnerabilityRow?.classList.contains('items-start')).toBe(true);
    expect(vulnerabilityRow?.classList.contains('items-center')).toBe(false);
    expect(selectedSbomFormat.value).toBe('cyclonedx-json');
    expect(loadDetailSecurityData).toHaveBeenCalledTimes(1);
    expect(loadDetailSbom).toHaveBeenCalledTimes(1);
  });

  it('renders compact logs tab via container logs component', () => {
    activeDetailTab.value = 'logs';

    const wrapper = mountComponent();
    const logsStub = wrapper.find('[data-test="container-logs-stub"]');

    expect(logsStub.exists()).toBe(true);
    expect(logsStub.attributes('data-id')).toBe('container-1');
    expect(logsStub.attributes('data-name')).toBe('nginx');
    expect(logsStub.attributes('data-compact')).toBe('true');
  });

  it('renders labels list when labels exist', () => {
    activeDetailTab.value = 'labels';
    const withLabels = createSelectedContainer();
    withLabels.details.labels = ['com.example.role=web'];
    selectedContainer.value = withLabels;

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Labels');
    expect(wrapper.text()).toContain('com.example.role=web');
  });

  it('mounts the label override panel for the selected container on the labels tab', () => {
    activeDetailTab.value = 'labels';
    selectedContainer.value = createSelectedContainer();

    const wrapper = mountComponent();

    const panel = wrapper.find('[data-test="label-overrides-panel-stub"]');
    expect(panel.exists()).toBe(true);
    expect(panel.attributes('data-id')).toBe(selectedContainer.value.id);
    activeDetailTab.value = 'overview';
    expect(mountComponent().find('[data-test="label-overrides-panel-stub"]').exists()).toBe(false);
  });

  it('fires action, skip, snooze, reset, and rollback latest handlers', async () => {
    activeDetailTab.value = 'actions';
    const actionable = createSelectedContainer();
    actionable.newTag = '1.25.0';
    selectedContainer.value = actionable;
    selectedSkipTags.value = ['v1.24.0'];
    selectedUpdatePolicy.value = { mode: 'manual' };
    selectedSnoozeUntil.value = '2026-03-21T00:00:00Z';
    detailBackups.value = [
      {
        id: 'latest-backup',
        imageName: 'nginx',
        imageTag: '1.24.0',
        timestamp: '2026-03-12T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();
    const previewButton = findButtonByText(wrapper, 'Preview update');
    const updateNowButton = findButtonByText(wrapper, 'Update now');
    const scanNowButton = findButtonByText(wrapper, 'Scan now');
    const skipButton = findButtonByText(wrapper, 'Skip this update');
    const snooze1dButton = findButtonByText(wrapper, 'Snooze 1d');
    const snooze7dButton = findButtonByText(wrapper, 'Snooze 7d');
    const snoozeUntilButton = findButtonByText(wrapper, 'Snooze until');
    const unsnoozeButton = findButtonByText(wrapper, 'Unsnooze');
    const clearSkipsButton = findButtonByText(wrapper, 'Clear skips');
    const clearPolicyButton = findButtonByText(wrapper, 'Clear policy');
    const rollbackLatestButton = findButtonByText(wrapper, 'Rollback latest');
    const dateInput = wrapper.find('input[type="date"]');

    await previewButton?.trigger('click');
    await updateNowButton?.trigger('click');
    await scanNowButton?.trigger('click');
    await skipButton?.trigger('click');
    await snooze1dButton?.trigger('click');
    await snooze7dButton?.trigger('click');
    await dateInput.setValue('2026-03-25');
    await snoozeUntilButton?.trigger('click');
    await unsnoozeButton?.trigger('click');
    await clearSkipsButton?.trigger('click');
    await clearPolicyButton?.trigger('click');
    await rollbackLatestButton?.trigger('click');

    expect(runContainerPreview).toHaveBeenCalledTimes(1);
    expect(mockConfirmUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
    expect(mockScanContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
    expect(mockSkipCurrentForSelected).toHaveBeenCalledTimes(1);
    expect(mockSnoozeSelected).toHaveBeenCalledWith(1);
    expect(mockSnoozeSelected).toHaveBeenCalledWith(7);
    expect(mockSnoozeSelectedUntilDate).toHaveBeenCalledTimes(1);
    expect(mockUnsnoozeSelected).toHaveBeenCalledTimes(1);
    expect(mockClearSkipsSelected).toHaveBeenCalledTimes(1);
    expect(mockClearPolicySelected).toHaveBeenCalledTimes(1);
    expect(mockConfirmRollback).toHaveBeenCalledWith();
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
    activeDetailTab.value = 'actions';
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
    activeDetailTab.value = 'actions';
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
    activeDetailTab.value = 'actions';
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="policy-group-maturityMode"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('words the revert controls as reverting to the inherited policy', () => {
    activeDetailTab.value = 'actions';
    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="policy-revert-all"]').text()).toBe(
      'Revert to inherited policy',
    );
    wrapper.unmount();
  });

  it('fires force update handler for blocked containers', async () => {
    activeDetailTab.value = 'actions';
    const blockedContainer = createSelectedContainer() as ReturnType<
      typeof createSelectedContainer
    > & {
      bouncer?: string;
    };
    blockedContainer.newTag = '1.25.0';
    blockedContainer.bouncer = 'blocked';
    selectedContainer.value = blockedContainer;

    const wrapper = mountComponent();
    const forceUpdateButton = findButtonByText(wrapper, 'Force update');

    await forceUpdateButton?.trigger('click');

    expect(mockConfirmForceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
  });

  it('keeps sensitive value masked when reveal response has no env list', async () => {
    mockRevealContainerEnv.mockResolvedValueOnce({});

    const wrapper = mountComponent();
    const passwordRow = wrapper
      .findAll('[data-test="container-side-tab-content"] .font-mono')
      .find((row) => row.text().includes('DB_PASSWORD'));
    const eyeButton = passwordRow?.find('button');

    await eyeButton?.trigger('click');
    await flushPromises();
    await nextTick();

    expect(passwordRow?.text()).toContain('\u2022\u2022\u2022\u2022\u2022');
    expect(wrapper.text()).not.toContain('Failed to reveal value');
  });

  it('renders overview version and registry conditional states', () => {
    activeDetailTab.value = 'overview';
    selectedComposePaths.value = ['/opt/stack/compose.yml'];
    selectedImageMetadata.value = {
      architecture: 'amd64',
      os: 'linux',
      digest: 'sha256:abc',
      created: '2026-03-10T10:00:00Z',
    };
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '1.26.0',
      releaseLink: 'https://example.com/release-notes',
      registryError: 'Registry authentication failed',
    };

    const wrapper = mountComponent();
    const releaseLink = wrapper.find('[data-test="release-link"]');

    expect(releaseLink.exists()).toBe(true);
    expect(releaseLink.attributes('aria-haspopup')).toBe('dialog');
    expect(wrapper.text()).toContain('1.26.0');
    expect(wrapper.text()).toContain('Registry authentication failed');
    expect(wrapper.text()).toContain('2026-03-10T10:00:00Z');
    expect(wrapper.text()).not.toContain('#1');
  });

  it('renders the standardized source, release, and registry quick-link group in the side detail (#295)', async () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      sourceRepo: 'github.com/example/nginx',
      releaseLink: 'https://example.test/releases/nginx-1.26.0',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    };

    const wrapper = mountComponent();
    const group = wrapper.get('[data-test="container-quick-links"]');
    expectContainerQuickLinks(group, 'registry.example.com');

    await group.get('[data-test="release-link"]').trigger('click');
    await nextTick();
    expect(document.body.querySelector('[data-test="release-notes-popover"]')).not.toBeNull();
  });

  it('renders no-update reason when no new tag is available', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      noUpdateReason: 'Pinned image digest has no newer tag',
    };

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Pinned image digest has no newer tag');
  });

  it('shows the rebuild-needed indicator only when baseImageUpdate is set', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '1.2.3',
      updateKind: 'minor',
      baseImageUpdate: true,
    };
    const flagged = mountComponent();
    expect(flagged.get('[data-test="base-image-update-badge"]').text()).toContain(
      'Base image update, rebuild needed',
    );

    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '1.2.3',
      updateKind: 'minor',
      baseImageUpdate: false,
    };
    expect(mountComponent().find('[data-test="base-image-update-badge"]').exists()).toBe(false);

    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '1.2.3',
      updateKind: 'minor',
    };
    expect(mountComponent().find('[data-test="base-image-update-badge"]').exists()).toBe(false);
  });

  it('lists the per-type update candidates under the version row', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '3.0.0',
      updateCandidates: [
        { kind: 'patch', tag: '1.2.9' },
        { kind: 'major', tag: '3.0.0' },
      ],
    };

    const wrapper = mountComponent();

    expect(wrapper.get('[data-test="update-candidate-patch"]').text()).toContain('1.2.9');
    expect(wrapper.get('[data-test="update-candidate-major"]').text()).toContain('3.0.0');
  });

  it('shows pinned-tag insight as a current-to-newer version row and kind pill (#498)', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: null,
      updateKind: null,
      updateInsight: { tag: 'v2.0.0', kind: 'minor' },
    };

    const wrapper = mountComponent();

    expect(wrapper.get('[data-test="container-side-insight-tag"]').text()).toBe('v2.0.0');
    expect(wrapper.get('[data-test="container-side-insight-kind-badge"]').text()).toBe('Minor');
    expect(wrapper.find('[data-test="update-insight-badge"]').exists()).toBe(false);
  });

  it('falls back to the neutral Unknown label for an unrecognized updateKind instead of rendering nothing (#display-honesty)', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      newTag: '2.0.0',
      updateKind: 'bogus-kind' as unknown as Container['updateKind'],
    };

    const wrapper = mountComponent();
    const text = wrapper.text();

    expect(text).toContain('Unknown');
    expect(text).not.toContain('bogus-kind');
  });

  it('shows floating tag badge in overview when tag precision is floating and digest watch is disabled', () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      tagPrecision: 'floating',
      imageDigestWatch: false,
    };

    const wrapper = mountComponent();

    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(true);
  });

  it('hides floating tag badge in overview when tag is specific or digest watch is enabled', async () => {
    activeDetailTab.value = 'overview';
    selectedContainer.value = {
      ...createSelectedContainer(),
      tagPrecision: 'specific',
      imageDigestWatch: false,
    };

    const wrapper = mountComponent();
    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(false);

    selectedContainer.value = {
      ...createSelectedContainer(),
      tagPrecision: 'floating',
      imageDigestWatch: true,
    };
    await nextTick();

    expect(wrapper.find('[data-test="floating-tag-badge"]').exists()).toBe(false);
  });

  it('renders vulnerability and SBOM loading/error states', () => {
    activeDetailTab.value = 'overview';
    detailVulnerabilityLoading.value = true;
    detailSbomLoading.value = true;

    const loadingWrapper = mountComponent();
    expect(loadingWrapper.text()).toContain('Refreshing...');
    expect(loadingWrapper.text()).toContain('Loading vulnerability data...');
    expect(loadingWrapper.text()).toContain('Loading SBOM...');
    expect(loadingWrapper.text()).toContain('Loading SBOM document...');

    detailVulnerabilityLoading.value = false;
    detailSbomLoading.value = false;
    detailVulnerabilityError.value = 'Vulnerability endpoint failed';
    detailSbomError.value = 'SBOM endpoint failed';
    const errorWrapper = mountComponent();

    expect(errorWrapper.text()).toContain('Vulnerability endpoint failed');
    expect(errorWrapper.text()).toContain('SBOM endpoint failed');
  });

  it('renders SBOM document branches for optional fields', () => {
    activeDetailTab.value = 'overview';
    sbomDocument.value = { schema: 'cyclonedx' };
    sbomComponentCount.value = null;
    sbomGeneratedAt.value = '2026-03-11T00:00:00Z';

    const generatedWrapper = mountComponent();
    expect(generatedWrapper.text()).toContain('generated:');
    expect(generatedWrapper.text()).not.toContain('components:');

    sbomComponentCount.value = 42;
    sbomGeneratedAt.value = null;
    const componentsWrapper = mountComponent();
    expect(componentsWrapper.text()).toContain('components:');
    expect(componentsWrapper.text()).not.toContain('generated:');
  });

  it('renders preview/policy alternate states and fallbacks', () => {
    activeDetailTab.value = 'actions';
    policyMessage.value = 'Policy applied';
    policyError.value = 'Policy warning';
    previewError.value = 'Preview transport failed';
    detailPreview.value = {
      isRunning: false,
      networks: [],
    };
    detailComposePreview.value = {
      files: ['/a.yml', '/b.yml'],
      writableFile: '/tmp/compose.yml',
      willWrite: true,
    };

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Policy applied');
    expect(wrapper.text()).toContain('Policy warning');
    expect(wrapper.text()).toContain('Preview transport failed');
    expect(wrapper.text()).toContain('Current: -');
    expect(wrapper.text()).toContain('New: -');
    expect(wrapper.text()).toContain('unknown');
    expect(wrapper.text()).toContain('Running: no');
    expect(wrapper.text()).toContain('Networks: -');
    expect(wrapper.text()).toContain('Compose files:');
    expect(wrapper.text()).toContain('Writable file:');
    expect(wrapper.text()).toContain('/tmp/compose.yml');
    expect(wrapper.text()).toContain('Writes compose file:');
    expect(wrapper.text()).toContain('Writes compose file: yes');
    expect(wrapper.text()).not.toContain('Compose service:');
    expect(wrapper.text()).not.toContain('Patch preview:');
  });

  it('renders trigger/backup/update-history alternate states', () => {
    activeDetailTab.value = 'actions';
    triggersLoading.value = true;
    backupsLoading.value = true;
    rollbackInProgress.value = 'latest';
    rollbackMessage.value = 'Rollback complete';
    rollbackError.value = 'Rollback warning';
    updateOperationsLoading.value = true;
    updateOperationsError.value = 'History endpoint failed';

    const loadingWrapper = mountComponent();
    expect(loadingWrapper.text()).toContain('Loading triggers...');
    expect(loadingWrapper.text()).toContain('Rolling back...');
    expect(loadingWrapper.text()).toContain('Loading backups...');
    expect(loadingWrapper.text()).toContain('Rollback complete');
    expect(loadingWrapper.text()).toContain('Rollback warning');
    expect(loadingWrapper.text()).toContain('Loading operation history...');
    expect(loadingWrapper.text()).toContain('History endpoint failed');

    triggersLoading.value = false;
    detailTriggers.value = [{ type: 'cron', name: 'nightly' }];
    triggerRunInProgress.value = 'cron.nightly';
    triggerMessage.value = 'Trigger completed';
    triggerError.value = 'Trigger warning';
    backupsLoading.value = false;
    rollbackInProgress.value = 'backup-1';
    detailBackups.value = [
      { id: 'backup-1', imageName: 'nginx', imageTag: '1.24.0', timestamp: '2026-03-12T00:00:00Z' },
    ];
    updateOperationsLoading.value = false;
    detailUpdateOperations.value = [
      {
        id: 'op-a',
        status: 'failed',
        phase: 'rollback-started',
        updatedAt: '2026-03-01T00:00:00Z',
        toVersion: '2.0.0',
        createdAt: '2026-03-01T00:00:00Z',
      },
      {
        id: 'op-b',
        status: 'failed',
        phase: 'rollback-started',
        updatedAt: '2026-03-02T00:00:00Z',
        fromVersion: '1.0.0',
        rollbackReason: 'manual',
        lastError: 'timeout',
        createdAt: '2026-03-02T00:00:00Z',
      },
    ];

    const dataWrapper = mountComponent();
    expect(dataWrapper.text()).toContain('Running...');
    expect(dataWrapper.text()).not.toContain('agent:');
    expect(dataWrapper.text()).toContain('Trigger completed');
    expect(dataWrapper.text()).toContain('Trigger warning');
    expect(dataWrapper.text()).toContain('Rolling...');
    expect(dataWrapper.text()).toContain('Version: ?');
    expect(dataWrapper.text()).toContain('Version: 1.0.0');
    expect(dataWrapper.text()).toContain('Rollback reason:');
    expect(dataWrapper.text()).toContain('manual');
    expect(dataWrapper.text()).toContain('Last error:');
    expect(dataWrapper.text()).toContain('timeout');
  });

  it('renders labels empty state and logs component without inline pause controls', async () => {
    activeDetailTab.value = 'labels';
    const labelsWrapper = mountComponent();
    expect(labelsWrapper.text()).toContain('No labels assigned');

    activeDetailTab.value = 'logs';
    await nextTick();

    const logsWrapper = mountComponent();
    const logsStub = logsWrapper.find('[data-test="container-logs-stub"]');
    expect(logsStub.exists()).toBe(true);
    expect(logsWrapper.text()).not.toContain('Auto-scroll paused');
  });

  it('omits optional preview and version rows when values are absent', () => {
    activeDetailTab.value = 'actions';
    detailPreview.value = {
      currentImage: 'nginx:latest',
      newImage: 'nginx:latest',
      isRunning: true,
      networks: 'bridge',
    };
    detailComposePreview.value = null;
    detailUpdateOperations.value = [
      {
        id: 'op-no-versions',
        status: 'succeeded',
        phase: 'succeeded',
        updatedAt: '2026-03-02T00:00:00Z',
        createdAt: '2026-03-02T00:00:00Z',
      },
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).not.toContain('Networks:');
    expect(wrapper.text()).not.toContain('Compose file:');
    expect(wrapper.text()).not.toContain('Writes compose file:');
    expect(wrapper.text()).not.toContain('Version:');
  });

  it('renders and wires the Recheck for Updates button when on actions tab', async () => {
    activeDetailTab.value = 'actions';
    const container = createSelectedContainer();
    container.newTag = '1.25.0';
    selectedContainer.value = container;

    const wrapper = mountComponent();
    const recheckButton = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('Recheck for updates'));
    expect(recheckButton).toBeDefined();
    await recheckButton?.trigger('click');
    expect(mockRecheckContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-1', name: 'nginx' }),
    );
  });

  it('disables the Recheck for Updates button and shows Rechecking… label while recheck is in progress', () => {
    activeDetailTab.value = 'actions';
    const container = createSelectedContainer();
    container.newTag = '1.25.0';
    selectedContainer.value = container;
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
    selectedContainer.value = { ...createSelectedContainer(), newTag: '1.2.3' };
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
