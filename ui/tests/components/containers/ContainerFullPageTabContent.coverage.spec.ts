import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DefineComponent, nextTick, ref } from 'vue';
import ContainerFullPageTabContent from '@/components/containers/ContainerFullPageTabContent.vue';
import FloatingTagBadge from '@/components/containers/FloatingTagBadge.vue';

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
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

const selectedContainer = ref(makeContainer());
const activeDetailTab = ref('overview');
const selectedSkipTags = ref<string[]>([]);
const selectedSkipDigests = ref<string[]>([]);
const selectedPolicyOverrideFields = ref(new Set<string>());
const selectedPolicyOverriddenFields = ref(new Set<string>());
const selectedPolicyGroupFields = ref(new Set<string>());
const selectedPolicyGroupName = ref<string | undefined>(undefined);
const detailUpdateOperations = ref<Array<Record<string, unknown>>>([]);
const updateMode = ref('manual');
const selectedImageMetadata = ref({ architecture: '', os: '', digest: '', created: '' });

const noopFn = () => undefined;
const mockConfirmUpdate = vi.fn();
const emptyRef = <T>(value: T) => ref(value);

vi.mock('@/services/container', () => ({
  revealContainerEnv: vi.fn(),
}));

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    activeDetailTab,
    selectedRuntimeOrigins: emptyRef({ entrypoint: 'unknown', cmd: 'unknown' }),
    runtimeOriginStyle: () => ({}),
    runtimeOriginLabel: () => 'unknown',
    selectedRuntimeDriftWarnings: emptyRef<string[]>([]),
    selectedComposePaths: emptyRef<string[]>([]),
    selectedLifecycleHooks: emptyRef({
      preUpdate: '',
      postUpdate: '',
      timeoutLabel: '60000ms',
      preAbortBehavior: '',
    }),
    lifecycleHookTemplateVariables: emptyRef<unknown[]>([]),
    selectedAutoRollbackConfig: emptyRef({
      enabledLabel: 'Disabled',
      windowLabel: '300000ms',
      intervalLabel: '10000ms',
    }),
    selectedImageMetadata,
    formatTimestamp: (value: string) => value,
    detailVulnerabilityLoading: emptyRef(false),
    detailSbomLoading: emptyRef(false),
    loadDetailSecurityData: noopFn,
    detailVulnerabilityError: emptyRef<string | null>(null),
    vulnerabilitySummary: emptyRef({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }),
    vulnerabilityTotal: emptyRef(0),
    vulnerabilityPreview: emptyRef<unknown[]>([]),
    severityStyle: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
    normalizeSeverity: (severity: string) => severity,
    getVulnerabilityPackage: () => 'pkg',
    sbomEnabled: emptyRef(true),
    selectedSbomFormat: emptyRef('spdx-json'),
    loadDetailSbom: noopFn,
    detailSbomError: emptyRef<string | null>(null),
    sbomDocument: emptyRef<unknown>(null),
    sbomComponentCount: emptyRef<number | null>(null),
    sbomGeneratedAt: emptyRef<string | null>(null),
    LOG_AUTO_FETCH_INTERVALS: [{ value: 0, label: 'Paused' }],
    containerAutoFetchInterval: emptyRef(0),
    getContainerLogs: () => [],
    containerLogRef: emptyRef(null),
    containerHandleLogScroll: noopFn,
    containerScrollBlocked: emptyRef(false),
    containerResumeAutoScroll: noopFn,
    previewLoading: emptyRef(false),
    runContainerPreview: noopFn,
    actionInProgress: emptyRef(new Map()),
    isContainerUpdateInProgress: () => false,
    isContainerUpdateQueued: () => false,
    policyInProgress: emptyRef<string | null>(null),
    skipCurrentForSelected: noopFn,
    snoozeSelected: noopFn,
    snoozeDateInput: emptyRef(''),
    snoozeSelectedUntilDate: noopFn,
    selectedSnoozeUntil: emptyRef<string | null>(null),
    unsnoozeSelected: noopFn,
    selectedSkipTags,
    selectedSkipDigests,
    clearSkipsSelected: noopFn,
    selectedUpdatePolicy: emptyRef<Record<string, unknown>>({}),
    selectedHasMaturityPolicy: emptyRef(false),
    selectedMaturityMode: emptyRef('mature'),
    selectedMaturityMinAgeDays: emptyRef(7),
    maturityModeInput: emptyRef('all'),
    maturityMinAgeDaysInput: emptyRef(7),
    maturitySkipReleasesInput: emptyRef(0),
    maturityReleaseFallbackDaysInput: emptyRef(0),
    setMaturityPolicySelected: noopFn,
    clearMaturityPolicySelected: noopFn,
    confirmClearPolicy: noopFn,
    revertPolicySelected: noopFn,
    selectedPolicyOverrideFields,
    selectedPolicyGroupFields,
    selectedPolicyGroupName,
    selectedPolicyOverriddenFields,
    policyMessage: emptyRef<string | null>(null),
    policyError: emptyRef<string | null>(null),
    removeSkipTagSelected: noopFn,
    removeSkipDigestSelected: noopFn,
    detailPreview: emptyRef<unknown>(null),
    detailComposePreview: emptyRef<unknown>(null),
    previewError: emptyRef<string | null>(null),
    previewErrorAction: emptyRef<unknown>(null),
    triggersLoading: emptyRef(false),
    detailTriggers: emptyRef<unknown[]>([]),
    unassociatedTriggers: emptyRef<unknown[]>([]),
    notificationSkips: emptyRef<unknown[]>([]),
    getTriggerKey: () => 'key',
    triggerRunInProgress: emptyRef<string | null>(null),
    runAssociatedTrigger: noopFn,
    triggerMessage: emptyRef<string | null>(null),
    triggerError: emptyRef<string | null>(null),
    backupsLoading: emptyRef(false),
    detailBackups: emptyRef<unknown[]>([]),
    rollbackInProgress: emptyRef<string | null>(null),
    confirmRollback: noopFn,
    rollbackMessage: emptyRef<string | null>(null),
    rollbackError: emptyRef<string | null>(null),
    updateOperationsLoading: emptyRef(false),
    detailUpdateOperations,
    getOperationStatusStyle: () => ({}),
    formatOperationStatus: (status: string) => `status:${status}`,
    formatOperationPhase: (phase: string) => `phase:${phase}`,
    formatRollbackReason: (reason: string) => `reason:${reason}`,
    updateOperationsError: emptyRef<string | null>(null),
    recheckContainer: noopFn,
    recheckingContainerId: emptyRef<string | null>(null),
    scanContainer: noopFn,
    confirmUpdate: mockConfirmUpdate,
    confirmForceUpdate: noopFn,
    updateMode,
    registryColorBg: () => 'var(--dd-bg-inset)',
    registryColorText: () => 'var(--dd-text)',
    registryLabel: () => 'Docker Hub',
    updateKindColor: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
  }),
}));

function mountComponent() {
  return mount(ContainerFullPageTabContent, {
    global: {
      stubs: {
        ContainerLogs: { template: '<div />', props: ['containerId', 'containerName', 'compact'] },
        AppIcon: { template: '<span />', props: ['name', 'size'] },
        LabelOverridesPanel: { props: ['containerId'], template: '<div />' },
        UpdateStatusPanel: {
          props: ['container', 'mode', 'hasActiveOperationBadge'],
          emits: ['update', 'open-tab'],
          template: '<div data-test="update-status-panel-stub" />',
        },
      },
    },
  });
}

describe('ContainerFullPageTabContent coverage', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    selectedContainer.value = makeContainer();
    activeDetailTab.value = 'overview';
    selectedSkipTags.value = [];
    selectedSkipDigests.value = [];
    selectedPolicyOverrideFields.value = new Set();
    selectedPolicyOverriddenFields.value = new Set();
    selectedPolicyGroupFields.value = new Set();
    selectedPolicyGroupName.value = undefined;
    detailUpdateOperations.value = [];
    updateMode.value = 'manual';
    selectedImageMetadata.value = { architecture: '', os: '', digest: '', created: '' };
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('openUpdateStatusTab', () => {
    it('confirms the update for the selected container when the panel emits update', async () => {
      const wrapper = mountComponent();
      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('update');
      await nextTick();

      expect(mockConfirmUpdate).toHaveBeenCalledWith(selectedContainer.value);
      wrapper.unmount();
    });

    it('switches tab and scrolls the named section into view', async () => {
      const scrollIntoView = vi.fn();
      const target = document.createElement('div');
      target.id = 'section-target';
      target.scrollIntoView = scrollIntoView;
      document.body.appendChild(target);
      vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });

      const wrapper = mountComponent();
      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('open-tab', 'actions', 'section-target');
      await nextTick();

      expect(activeDetailTab.value).toBe('actions');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
      wrapper.unmount();
    });

    it('tolerates a section id with no matching element', async () => {
      vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });

      const wrapper = mountComponent();
      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('open-tab', 'actions', 'missing-section');
      await nextTick();

      expect(activeDetailTab.value).toBe('actions');
      wrapper.unmount();
    });

    it('switches tab without scheduling a scroll when no section is given', async () => {
      const raf = vi.spyOn(globalThis, 'requestAnimationFrame');

      const wrapper = mountComponent();
      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('open-tab', 'logs');
      await nextTick();

      expect(activeDetailTab.value).toBe('logs');
      expect(raf).not.toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  describe('overview digest rendering', () => {
    it('shows the pinned digest as the current value and the new digest as latest', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: 'sha256:aaaaaaaaaaaaaaaaaaaa',
        newDigest: 'sha256:bbbbbbbbbbbbbbbbbbbb',
        newTag: undefined,
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('Latest:');
      expect(wrapper.find('[data-test="container-fullpage-digest-subline"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('falls back to the tag when pinned but no current digest is known', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: undefined,
        newTag: undefined,
        updateKind: null,
      });

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('1.0');
      wrapper.unmount();
    });

    it('renders the digest subline for an unpinned digest update', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: false,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: 'sha256:dddddddddddddddddddd',
        newTag: undefined,
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="container-fullpage-digest-subline"]').exists()).toBe(true);
      wrapper.unmount();
    });

    it('does not render the digest subline for a pinned container', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: 'sha256:dddddddddddddddddddd',
        newTag: undefined,
        updateKind: 'minor',
      });

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="container-fullpage-digest-subline"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('does not render the digest subline when the new digest is missing', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: false,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: undefined,
        newTag: undefined,
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="container-fullpage-digest-subline"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('does not render the digest subline when the current digest is missing', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: false,
        currentDigest: undefined,
        newDigest: 'sha256:dddddddddddddddddddd',
        newTag: undefined,
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="container-fullpage-digest-subline"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('does not take the pinned-digest latest branch when the pinned update is not a digest kind', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: 'sha256:dddddddddddddddddddd',
        newTag: '2.0',
        updateKind: 'major',
      });

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('2.0');
      wrapper.unmount();
    });

    it('does not take the pinned-digest latest branch without a new digest', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: undefined,
        newTag: '2.0',
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('2.0');
      wrapper.unmount();
    });

    it('does not take the pinned-digest latest branch without a current digest', () => {
      selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: undefined,
        newDigest: 'sha256:dddddddddddddddddddd',
        newTag: '2.0',
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('2.0');
      wrapper.unmount();
    });
  });

  describe('overview badge row', () => {
    it('renders the suggested/floating row for a floating tag with digest watch disabled', () => {
      selectedContainer.value = makeContainer({
        newTag: undefined,
        updateKind: null,
        suggestedTag: undefined,
        tagPrecision: 'floating',
        imageDigestWatch: false,
      });

      const wrapper = mountComponent();

      expect(wrapper.findComponent(FloatingTagBadge).exists()).toBe(true);
      wrapper.unmount();
    });

    it('omits the badge row for a floating tag when digest watch is enabled', () => {
      selectedContainer.value = makeContainer({
        newTag: undefined,
        updateKind: null,
        suggestedTag: undefined,
        tagPrecision: 'floating',
        imageDigestWatch: true,
      });

      const wrapper = mountComponent();

      expect(wrapper.findComponent(FloatingTagBadge).exists()).toBe(false);
      wrapper.unmount();
    });

    it('omits the badge row for a non-floating tag with no kind or suggestion', () => {
      selectedContainer.value = makeContainer({
        newTag: undefined,
        updateKind: null,
        suggestedTag: undefined,
        tagPrecision: 'exact',
      });

      const wrapper = mountComponent();

      expect(wrapper.findComponent(FloatingTagBadge).exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('actions tab', () => {
    it('renders a disabled Blocked button when a hard blocker exists on a raw update candidate', () => {
      activeDetailTab.value = 'actions';
      selectedContainer.value = makeContainer({
        updateEligibility: {
          eligible: false,
          blockers: [
            { reason: 'security-scan-blocked', message: 'Scan blocked', severity: 'hard' },
          ],
          evaluatedAt: '2026-07-12T00:00:00.000Z',
        },
      });

      const wrapper = mountComponent();
      const blocked = wrapper.findAll('button').find((button) => button.text().includes('Blocked'));

      expect(blocked?.attributes('disabled')).toBeDefined();
      wrapper.unmount();
    });

    it('falls through to the update button when the only blocker is soft', () => {
      activeDetailTab.value = 'actions';
      selectedContainer.value = makeContainer({
        updateEligibility: {
          eligible: true,
          blockers: [{ reason: 'snoozed', message: 'Snoozed', severity: 'soft' }],
          evaluatedAt: '2026-07-12T00:00:00.000Z',
        },
      });

      const wrapper = mountComponent();

      expect(wrapper.findAll('button').some((button) => button.text().includes('Blocked'))).toBe(
        false,
      );
      wrapper.unmount();
    });

    it('shows the group chip for skipped tags and skipped digests', () => {
      activeDetailTab.value = 'actions';
      selectedPolicyGroupName.value = 'payments';
      selectedPolicyGroupFields.value = new Set(['skipTags', 'skipDigests']);
      selectedPolicyOverrideFields.value = new Set(['skipTags', 'skipDigests']);
      selectedPolicyOverriddenFields.value = new Set(['skipTags', 'skipDigests']);
      selectedSkipTags.value = ['1.2.3'];
      selectedSkipDigests.value = ['sha256:abc'];

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="policy-group-skipTags"]').text()).toBe('Group: payments');
      expect(wrapper.find('[data-test="policy-group-skipDigests"]').text()).toBe('Group: payments');
      expect(wrapper.find('[data-test="policy-overridden-skipTags"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="policy-overridden-skipDigests"]').exists()).toBe(true);
      wrapper.unmount();
    });

    it('hides the skipped-digests overridden badge and group chip when not overridden or grouped', () => {
      activeDetailTab.value = 'actions';
      selectedPolicyGroupName.value = 'payments';
      selectedPolicyGroupFields.value = new Set();
      selectedPolicyOverrideFields.value = new Set(['skipTags', 'skipDigests']);
      selectedPolicyOverriddenFields.value = new Set();
      selectedSkipTags.value = ['1.2.3'];
      selectedSkipDigests.value = ['sha256:abc'];

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="policy-group-skipTags"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="policy-group-skipDigests"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="policy-overridden-skipTags"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="policy-overridden-skipDigests"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('timestamps an update operation with createdAt when updatedAt is absent', () => {
      activeDetailTab.value = 'actions';
      detailUpdateOperations.value = [
        {
          id: 'op-created-only',
          status: 'in-progress',
          phase: 'pulling',
          createdAt: '2026-03-12T00:00:00Z',
        },
      ];

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('2026-03-12T00:00:00Z');
      wrapper.unmount();
    });
  });
});
