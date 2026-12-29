import { mount } from '@vue/test-utils';
import UpdateStatusPanel from '@/components/containers/UpdateStatusPanel.vue';
import type { UpdateEligibility } from '@/types/container';

const routerPush = vi.fn();

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return { ...actual, useRouter: () => ({ push: routerPush }) };
});

function eligibility(
  reason?: 'snoozed' | 'security-scan-blocked' | 'trigger-not-included',
): UpdateEligibility {
  return {
    eligible: reason === undefined,
    blockers: reason
      ? [
          {
            reason,
            severity: severityForReason(reason),
            message: 'Condition detail.',
            actionable: true,
          },
        ]
      : [],
    evaluatedAt: '2026-07-12T00:00:00.000Z',
  };
}

// `trigger-not-included`'s severity is 'hard' as of v1.7.0
// (spec-6.0.1-action-policy.md slice 6) — see DEPRECATIONS.md.
function severityForReason(reason: 'snoozed' | 'security-scan-blocked' | 'trigger-not-included') {
  return reason === 'snoozed' ? 'soft' : 'hard';
}

function container(reason?: 'snoozed' | 'security-scan-blocked' | 'trigger-not-included') {
  return {
    id: 'container-1',
    name: 'nginx',
    newTag: '1.2.3',
    updateEligibility: eligibility(reason),
  };
}

describe('UpdateStatusPanel', () => {
  beforeEach(() => routerPush.mockReset());

  it('renders the summary and emits a manual update request', async () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container(), mode: 'manual' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-test="update-status-summary"]').text()).toContain(
      'Update available, ready to apply manually.',
    );
    await wrapper.get('[data-test="update-status-manual-cta"]').trigger('click');
    expect(wrapper.emitted('update')).toHaveLength(1);
    // No conditions, no dryRunTriggerId, no insightNote — the details block's
    // three-way v-if should stay entirely closed.
    expect(wrapper.find('details').exists()).toBe(false);
    // No actionPolicy on this eligibility payload — no badge.
    expect(wrapper.find('[data-test="update-status-action-policy-badge"]').exists()).toBe(false);
  });

  it('paints panel and condition text with the text colours, not the fills', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container('snoozed'), mode: 'manual' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    const panel = wrapper.get('[data-test="update-status-panel"]').attributes('style');
    expect(panel).toMatch(/[^-]color: var\(--dd-[a-z]+-badge\)/);
    const condition = wrapper.get('[data-reason="snoozed"]').attributes('style');
    expect(condition).toMatch(/color: var\(--dd-[a-z]+-text\)/);
  });

  it('shows the Auto badge when the eligibility payload resolves to auto', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            ...eligibility(),
            actionPolicy: { state: 'auto', triggerId: 'docker.update' },
          },
        },
        mode: 'manual',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-test="update-status-action-policy-badge"]').text()).toBe('Auto');
  });

  it.each([
    ['manual', 'Manual'],
    ['blocked', 'Blocked'],
  ] as const)('shows the %s badge when the eligibility payload resolves to it', (state, label) => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            ...eligibility(),
            actionPolicy: { state, triggerId: 'docker.update' },
          },
        },
        mode: 'manual',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-test="update-status-action-policy-badge"]').text()).toBe(label);
  });

  it('renders a pinned-tag insight as newer-but-non-actionable with an informational detail row (#498)', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'immich-machine-learning',
          newTag: null,
          updateInsight: { tag: 'v3.0.2-openvino', kind: 'major' as const },
          updateEligibility: eligibility(),
        },
        mode: 'manual',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-test="update-status-panel"]').attributes('data-state')).toBe(
      'insight',
    );
    expect(wrapper.get('[data-test="update-status-summary"]').text()).toBe(
      'Newer version available. This tag is pinned.',
    );
    const insightRow = wrapper.get('[data-reason="update-insight"]');
    expect(insightRow.attributes('data-tone')).toBe('info');
    expect(insightRow.text()).toBe(
      "Newer version available: v3.0.2-openvino. This tag is pinned, so drydock won't update it automatically.",
    );
    expect(wrapper.find('[data-test="update-status-manual-cta"]').exists()).toBe(false);
  });

  it('keeps notify-mode conditions collapsed and disables the CTA', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container('snoozed'), mode: 'notify' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('details').attributes('open')).toBeUndefined();
    expect(wrapper.get('[data-test="update-status-manual-cta"]').attributes()).toHaveProperty(
      'disabled',
    );
  });

  it('emits an in-panel tab action for policy conditions', async () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container('snoozed'), mode: 'manual' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    await wrapper.get('[data-test="update-status-action-snoozed"]').trigger('click');
    expect(wrapper.emitted('open-tab')).toEqual([['actions', 'update-policy']]);
  });

  it('navigates to an existing route for route-backed conditions', async () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container('security-scan-blocked'), mode: 'manual' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    await wrapper.get('[data-test="update-status-action-security-scan-blocked"]').trigger('click');
    expect(routerPush).toHaveBeenCalledWith({ path: '/security' });
  });

  it('renders configuration docs actions as safe accessible external links', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: { container: container('trigger-not-included'), mode: 'manual' },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    const action = wrapper.get('[data-test="update-status-action-trigger-not-included"]');
    expect(action.element.tagName).toBe('A');
    expect(action.attributes('href')).toBe(
      'https://getdrydock.com/docs/configuration/actions/update-eligibility#reasons-reference',
    );
    expect(action.attributes('target')).toBe('_blank');
    expect(action.attributes('rel')).toBe('noopener noreferrer');
    expect(action.text()).toBe('Configure trigger labels');
  });

  it('renders each condition with its own severity tone', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          ...container(),
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-07-12T00:00:00.000Z',
            blockers: [
              {
                reason: 'security-scan-blocked',
                severity: 'hard',
                message: 'Security blocked.',
                actionable: true,
              },
              {
                reason: 'snoozed',
                severity: 'soft',
                message: 'Snoozed.',
                actionable: true,
              },
            ],
          },
        },
        mode: 'manual',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-reason="security-scan-blocked"]').attributes('data-tone')).toBe(
      'danger',
    );
    expect(wrapper.get('[data-reason="snoozed"]').attributes('data-tone')).toBe('warning');
  });

  it('renders one collapsed lift-countdown line for a liftable condition (#display-honesty)', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-07-12T00:00:00.000Z',
            blockers: [
              {
                reason: 'maturity-not-reached',
                severity: 'soft',
                message: 'Maturity policy requires updates to be at least 7 days old.',
                actionable: true,
                liftableAt: '2026-07-18T12:00:00.000Z',
                details: { minAgeDays: 7 },
              },
            ],
          },
        },
        mode: 'manual',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    const condition = wrapper.get('[data-reason="maturity-not-reached"]');
    // The old two-line rendering (countdown span + a separate "Lifts at {date}" line)
    // collapsed into one liftCountdown line: "{countdown} · unlocks {date}".
    const countdownLine = condition.find('.dd-text-muted');
    expect(countdownLine.exists()).toBe(true);
    expect(countdownLine.text()).toContain('unlocks');
    expect(countdownLine.text()).toMatch(/^.+ · unlocks .+$/);
  });

  it('shows the effective dry-run trigger and labels the update action as preview-only', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: container(),
        mode: 'manual',
        dryRunTriggerId: 'docker.local',
      },
      global: { stubs: { AppIcon: { template: '<span />' } } },
    });

    expect(wrapper.get('[data-reason="dry-run-trigger"]').text()).toContain(
      'Action trigger docker.local is in dry-run mode',
    );
    expect(wrapper.get('[data-test="update-status-manual-cta"]').text()).toBe('Preview only');
    expect(wrapper.get('[data-test="update-status-manual-cta"]').classes()).toContain('min-h-11');
  });
});
