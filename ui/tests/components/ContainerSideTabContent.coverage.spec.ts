import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DefineComponent, ref } from 'vue';
import ContainerSideTabContent from '@/components/containers/ContainerSideTabContent.vue';
import type { Container } from '@/types/container';

const { ctxHolder } = vi.hoisted(() => ({ ctxHolder: { current: null as any } }));

vi.mock('@/services/container', () => ({
  revealContainerEnv: vi.fn(),
}));

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ctxHolder.current,
}));

function makeContainer(overrides: Record<string, unknown> = {}): Container {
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
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  } as unknown as Container;
}

function makeContext() {
  return {
    selectedContainer: ref(makeContainer()),
    activeDetailTab: ref('overview'),
    selectedRuntimeOrigins: ref({ entrypoint: 'unknown', cmd: 'unknown' }),
    runtimeOriginStyle: () => ({}),
    runtimeOriginLabel: () => '',
    selectedRuntimeDriftWarnings: ref<string[]>([]),
    selectedComposePaths: ref<string[]>([]),
    selectedLifecycleHooks: ref({
      preUpdate: undefined,
      postUpdate: undefined,
      timeoutLabel: '60000ms (default)',
      preAbortBehavior: undefined,
    }),
    lifecycleHookTemplateVariables: ref([]),
    selectedAutoRollbackConfig: ref({ enabledLabel: 'off', windowLabel: '1', intervalLabel: '2' }),
    selectedImageMetadata: ref({
      architecture: undefined,
      os: undefined,
      digest: undefined,
      created: undefined,
    }),
    formatTimestamp: (value: string) => value,
    detailVulnerabilityLoading: ref(false),
    detailSbomLoading: ref(false),
    loadDetailSecurityData: vi.fn(),
    detailVulnerabilityError: ref(null),
    vulnerabilitySummary: ref({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }),
    vulnerabilityTotal: ref(0),
    vulnerabilityPreview: ref([]),
    severityStyle: () => ({}),
    normalizeSeverity: (severity: string) => severity,
    getVulnerabilityPackage: () => '',
    sbomEnabled: ref(true),
    selectedSbomFormat: ref('spdx-json'),
    loadDetailSbom: vi.fn(),
    detailSbomError: ref(null),
    sbomDocument: ref(null),
    sbomComponentCount: ref(0),
    sbomGeneratedAt: ref(null),
    previewLoading: ref(false),
    runContainerPreview: vi.fn(),
    actionInProgress: ref(new Map()),
    isContainerUpdateInProgress: () => false,
    isContainerUpdateQueued: () => false,
    policyInProgress: ref(null),
    skipCurrentForSelected: vi.fn(),
    snoozeSelected: vi.fn(),
    snoozeDateInput: ref(''),
    snoozeSelectedUntilDate: vi.fn(),
    selectedSnoozeUntil: ref(null),
    unsnoozeSelected: vi.fn(),
    selectedSkipTags: ref<string[]>([]),
    selectedSkipDigests: ref<string[]>([]),
    clearSkipsSelected: vi.fn(),
    selectedUpdatePolicy: ref({}),
    selectedHasMaturityPolicy: ref(false),
    selectedMaturityMode: ref('all'),
    selectedMaturityMinAgeDays: ref(7),
    maturityModeInput: ref('all'),
    maturityMinAgeDaysInput: ref(7),
    maturitySkipReleasesInput: ref(0),
    maturityReleaseFallbackDaysInput: ref(0),
    setMaturityPolicySelected: vi.fn(),
    clearMaturityPolicySelected: vi.fn(),
    confirmClearPolicy: vi.fn(),
    revertPolicySelected: vi.fn(),
    selectedPolicyOverrideFields: ref(new Set<string>()),
    selectedPolicyGroupFields: ref(new Set<string>()),
    selectedPolicyGroupName: ref<string | undefined>(undefined),
    selectedPolicyOverriddenFields: ref(new Set<string>()),
    policyMessage: ref(null),
    policyError: ref(null),
    removeSkipTagSelected: vi.fn(),
    removeSkipDigestSelected: vi.fn(),
    detailPreview: ref(null),
    detailComposePreview: ref(null),
    previewError: ref<string | null>(null),
    previewErrorAction: ref<{ href: string; label: string } | undefined>(undefined),
    triggersLoading: ref(false),
    detailTriggers: ref<any[]>([]),
    unassociatedTriggers: ref<any[]>([]),
    notificationSkips: ref<any[]>([]),
    getTriggerKey: (trigger: { type: string; name: string }) => `${trigger.type}.${trigger.name}`,
    triggerRunInProgress: ref(null),
    runAssociatedTrigger: vi.fn(),
    triggerMessage: ref(null),
    triggerError: ref(null),
    backupsLoading: ref(false),
    detailBackups: ref<any[]>([]),
    rollbackInProgress: ref(null),
    confirmRollback: vi.fn(),
    rollbackMessage: ref(null),
    rollbackError: ref(null),
    updateOperationsLoading: ref(false),
    detailUpdateOperations: ref<any[]>([]),
    getOperationStatusStyle: () => ({}),
    formatOperationStatus: (status: string) => status,
    formatOperationPhase: (phase: string) => phase,
    formatRollbackReason: (reason: string) => reason,
    updateOperationsError: ref(null),
    recheckContainer: vi.fn(),
    recheckingContainerId: ref(null),
    scanContainer: vi.fn(),
    confirmUpdate: vi.fn(),
    confirmForceUpdate: vi.fn(),
    updateKindColor: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
    registryColorBg: () => 'var(--dd-bg-inset)',
    registryColorText: () => 'var(--dd-text)',
    registryLabel: () => 'Docker Hub',
    updateMode: ref<'notify' | 'manual' | 'auto'>('manual'),
  };
}

const mountedWrappers: Array<{ unmount: () => void }> = [];

function mountComponent() {
  const wrapper = mount(ContainerSideTabContent, {
    global: {
      stubs: {
        AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
        ContainerStats: {
          props: ['containerId', 'compact'],
          template: '<div data-test="container-stats-stub" :data-id="containerId" />',
        },
        UpdateStatusPanel: {
          props: ['container', 'mode', 'hasActiveOperationBadge'],
          emits: ['update', 'open-tab'],
          template: '<div data-test="update-status-panel-stub" />',
        },
        CopyableTag: {
          props: ['tag'],
          template: '<span class="copyable-tag" :data-tag="tag"><slot /></span>',
        },
      },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('ContainerSideTabContent coverage', () => {
  let ctx: ReturnType<typeof makeContext>;

  beforeEach(() => {
    setActivePinia(createPinia());
    ctx = makeContext();
    ctxHolder.current = ctx;
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  describe('version line', () => {
    it('shows the short digest and the new digest for a digest-pinned digest update', () => {
      ctx.selectedContainer.value = makeContainer({
        isDigestPinned: true,
        currentDigest: 'sha256:aaaaaaaaaaaaaaaaaaaa',
        newDigest: 'sha256:bbbbbbbbbbbbbbbbbbbb',
        updateKind: 'digest',
      });

      const wrapper = mountComponent();
      const tags = wrapper.findAll('.copyable-tag').map((tag) => tag.attributes('data-tag'));

      expect(tags).toContain('sha256:aaaaaaaaaaaaaaaaaaaa');
      expect(tags).toContain('sha256:bbbbbbbbbbbbbbbbbbbb');
      expect(wrapper.find('[data-test="container-side-digest-subline"]').exists()).toBe(false);
    });

    it.each([
      [
        'no current digest',
        { currentDigest: undefined, newDigest: 'sha256:new', updateKind: 'digest', newTag: '2.0' },
        ['latest', '2.0'],
      ],
      [
        'a tag update',
        {
          currentDigest: 'sha256:cur',
          newDigest: 'sha256:new',
          updateKind: 'major',
          newTag: '2.0',
        },
        ['sha256:cur', '2.0'],
      ],
      [
        'no new digest',
        { currentDigest: 'sha256:cur', newDigest: undefined, updateKind: 'digest' },
        ['sha256:cur'],
      ],
    ])(
      'does not show a digest arrow for a digest-pinned container with %s',
      (_label, extra, expectedTags) => {
        ctx.selectedContainer.value = makeContainer({ isDigestPinned: true, ...extra });

        const wrapper = mountComponent();

        expect(wrapper.findAll('.copyable-tag').map((tag) => tag.attributes('data-tag'))).toEqual(
          expectedTags,
        );
      },
    );

    it('shows the digest subline for an unpinned digest update with both digests', () => {
      ctx.selectedContainer.value = makeContainer({
        isDigestPinned: false,
        currentDigest: 'sha256:cccccccccccccccccccc',
        newDigest: 'sha256:dddddddddddddddddddd',
        updateKind: 'digest',
      });

      const wrapper = mountComponent();

      const subline = wrapper.get('[data-test="container-side-digest-subline"]');
      const tags = subline.findAll('.copyable-tag').map((tag) => tag.attributes('data-tag'));
      expect(tags).toEqual(['sha256:cccccccccccccccccccc', 'sha256:dddddddddddddddddddd']);
    });

    it.each([
      ['a new digest', { currentDigest: 'sha256:cur', newDigest: undefined }],
      ['a current digest', { currentDigest: undefined, newDigest: 'sha256:new' }],
    ])('hides the digest subline when the unpinned update lacks %s', (_label, extra) => {
      ctx.selectedContainer.value = makeContainer({ updateKind: 'digest', ...extra });

      const wrapper = mountComponent();

      expect(wrapper.find('[data-test="container-side-digest-subline"]').exists()).toBe(false);
    });
  });

  describe('update status panel', () => {
    it('confirms the update when the panel asks for it', () => {
      const wrapper = mountComponent();

      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('update');

      expect(ctx.confirmUpdate).toHaveBeenCalledWith(ctx.selectedContainer.value);
    });

    it('switches tabs and scrolls to the requested section, tolerating a missing one', () => {
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        callback(0);
        return 0;
      });
      const target = document.createElement('div');
      target.id = 'update-policy';
      target.scrollIntoView = vi.fn();
      document.body.appendChild(target);
      const wrapper = mountComponent();
      const panel = wrapper.findComponent<DefineComponent>(
        '[data-test="update-status-panel-stub"]',
      );

      panel.vm.$emit('open-tab', 'actions', 'update-policy');
      expect(ctx.activeDetailTab.value).toBe('actions');
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });

      ctx.activeDetailTab.value = 'overview';
      panel.vm.$emit('open-tab', 'actions', 'no-such-section');
      expect(ctx.activeDetailTab.value).toBe('actions');
      expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
    });

    it('switches tabs without scrolling when no section is given', () => {
      const raf = vi.fn();
      vi.stubGlobal('requestAnimationFrame', raf);
      const wrapper = mountComponent();

      wrapper
        .findComponent<DefineComponent>('[data-test="update-status-panel-stub"]')
        .vm.$emit('open-tab', 'logs');

      expect(ctx.activeDetailTab.value).toBe('logs');
      expect(raf).not.toHaveBeenCalled();
    });
  });

  describe('stats tab', () => {
    it('renders the container stats for the selected container', () => {
      ctx.activeDetailTab.value = 'stats';

      const wrapper = mountComponent();

      expect(wrapper.get('[data-test="container-stats-stub"]').attributes('data-id')).toBe(
        'container-1',
      );
    });
  });

  describe('actions tab', () => {
    beforeEach(() => {
      ctx.activeDetailTab.value = 'actions';
    });

    it('disables a blocked update instead of offering the update or force actions', () => {
      ctx.selectedContainer.value = makeContainer({
        newTag: '2.0',
        updateEligibility: {
          eligible: false,
          blockers: [{ reason: 'security-scan-blocked', message: 'blocked', severity: 'hard' }],
          evaluatedAt: '2026-07-12T00:00:00.000Z',
        },
      });

      const wrapper = mountComponent();
      const buttonLabels = wrapper.findAll('button').map((button) => button.text().trim());
      const blocked = wrapper
        .findAll('button')
        .find((button) => button.text().trim() === 'Blocked');

      expect(blocked?.attributes('disabled')).toBeDefined();
      expect(buttonLabels).not.toContain('Update Now');
      expect(buttonLabels).not.toContain('Force Update');
    });

    it('labels group and override sources on skipped tags and digests and wires their reverts', async () => {
      ctx.selectedSkipTags.value = ['v1'];
      ctx.selectedSkipDigests.value = ['sha256:skip'];
      ctx.selectedPolicyGroupName.value = 'prod';
      ctx.selectedPolicyGroupFields.value = new Set(['skipTags', 'skipDigests']);
      ctx.selectedPolicyOverriddenFields.value = new Set(['skipTags', 'skipDigests']);
      ctx.selectedPolicyOverrideFields.value = new Set(['skipTags', 'skipDigests']);

      const wrapper = mountComponent();

      for (const field of ['skipTags', 'skipDigests']) {
        expect(wrapper.find(`[data-test="policy-group-${field}"]`).exists()).toBe(true);
        expect(wrapper.find(`[data-test="policy-overridden-${field}"]`).exists()).toBe(true);
        await wrapper.get(`[data-test="policy-revert-${field}"]`).trigger('click');
        expect(ctx.revertPolicySelected).toHaveBeenCalledWith(field);
      }
    });

    it('offers the link for a preview error that carries an action', () => {
      ctx.previewError.value = 'Preview failed';
      ctx.previewErrorAction.value = { href: '/settings', label: 'Open settings' };

      const wrapper = mountComponent();

      const action = wrapper.get('[data-test="preview-error-action"]');
      expect(action.attributes('href')).toBe('/settings');
      expect(action.text()).toBe('Open settings');
    });

    it('marks auto-resolved triggers with a badge and leaves others plain', () => {
      ctx.detailTriggers.value = [
        { type: 'docker', name: 'auto-one', resolvedState: 'auto' },
        { type: 'slack', name: 'plain', agent: 'edge' },
      ];

      const wrapper = mountComponent();

      const auto = wrapper.get('[data-trigger-key="docker.auto-one"]');
      const plain = wrapper.get('[data-trigger-key="slack.plain"]');
      expect(auto.findAll('.badge, span').length).toBeGreaterThan(
        plain.findAll('.badge, span').length,
      );
      expect(plain.text()).toContain('edge');
    });

    it('falls back to the created time for an operation that was never updated', () => {
      ctx.detailUpdateOperations.value = [
        {
          id: 'op-1',
          status: 'succeeded',
          phase: 'done',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: undefined,
        },
        {
          id: 'op-2',
          status: 'succeeded',
          phase: 'done',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-02T00:00:00.000Z',
        },
      ];

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('2026-01-01T00:00:00.000Z');
      expect(wrapper.text()).toContain('2026-02-02T00:00:00.000Z');
    });
  });
});
