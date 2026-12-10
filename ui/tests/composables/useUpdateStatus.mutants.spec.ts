import { mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import {
  deriveUpdateStatus,
  ELIGIBILITY_DOCS,
  type UpdateStatusInput,
  type UpdateStatusViewModel,
  useUpdateStatus,
} from '@/composables/useUpdateStatus';
import type { UpdateBlocker, UpdateEligibility } from '@/types/container';

function blocker(overrides: Partial<UpdateBlocker> = {}): UpdateBlocker {
  return {
    reason: overrides.reason ?? 'snoozed',
    severity: overrides.severity,
    message: overrides.message ?? 'Policy condition.',
    actionable: overrides.actionable ?? true,
    details: overrides.details,
  };
}

function eligibility(
  blockers: UpdateBlocker[] = [],
  extras: Partial<UpdateEligibility> = {},
): UpdateEligibility {
  return {
    eligible: blockers.length === 0,
    blockers,
    evaluatedAt: '2026-07-12T00:00:00.000Z',
    ...extras,
  };
}

function input(
  updateEligibility: UpdateEligibility,
  overrides: Partial<UpdateStatusInput> = {},
  container: Partial<UpdateStatusInput['container']> = {},
): UpdateStatusInput {
  return {
    container: {
      id: 'container-1',
      name: 'nginx',
      newTag: '1.2.3',
      newDigest: null,
      updateEligibility,
      ...container,
    },
    mode: 'manual',
    hasActiveOperationBadge: false,
    t: i18n.global.t,
    ...overrides,
  };
}

describe('deriveUpdateStatus state presentation', () => {
  it('reports unknown with a warning icon when the last check failed', () => {
    const status = deriveUpdateStatus(
      input(eligibility(), {}, { newTag: null, registryError: 'registry unavailable' }),
    );

    expect(status).toMatchObject({
      state: 'unknown',
      tone: 'warning',
      icon: 'warning',
      summary: 'Update status unknown. The last check could not complete.',
      hasUpdate: false,
      manualUpdateDisabled: true,
    });
  });

  it('reports a pinned-tag insight with a pin icon', () => {
    const status = deriveUpdateStatus(
      input(eligibility(), {}, { newTag: null, updateInsight: { tag: 'v3.0.2', kind: 'major' } }),
    );

    expect(status).toMatchObject({
      state: 'insight',
      tone: 'info',
      icon: 'pin',
      summary: 'Newer version available — this tag is pinned.',
    });
  });

  it('reports up to date with the up-to-date icon', () => {
    const status = deriveUpdateStatus(input(eligibility(), {}, { newTag: null }));

    expect(status).toMatchObject({
      state: 'up-to-date',
      tone: 'success',
      icon: 'up-to-date',
      summary: 'Up to date.',
      detailsCollapsed: false,
    });
  });

  it('reports an update that is running from its blocker alone, without the badge', () => {
    const status = deriveUpdateStatus(
      input(
        eligibility([blocker({ reason: 'active-operation', severity: 'hard' })]),
        {},
        { newTag: null },
      ),
    );

    expect(status).toMatchObject({
      state: 'in-progress',
      tone: 'info',
      icon: 'spinner',
      summary: 'Update in progress.',
      hasUpdate: true,
      manualUpdateDisabled: true,
    });
    expect(status.conditions).toHaveLength(1);
    expect(status.conditions[0]).toMatchObject({
      reason: 'active-operation',
      tone: 'info',
      icon: 'spinner',
      heading: 'Update already running',
      action: {
        kind: 'tab',
        label: 'View update operation',
        tab: 'actions',
        section: 'update-operation-history',
      },
    });
  });

  it('reports notify mode with the details collapsed', () => {
    const status = deriveUpdateStatus(input(eligibility(), { mode: 'notify' }));

    expect(status).toMatchObject({
      state: 'notify',
      tone: 'neutral',
      icon: 'notifications',
      summary: "Notifications only — Drydock won't apply updates.",
      detailsCollapsed: true,
      manualUpdateDisabled: true,
    });
  });

  it('reports a hard blocker with the lock icon', () => {
    const status = deriveUpdateStatus(
      input(eligibility([blocker({ reason: 'security-scan-blocked', severity: 'hard' })])),
    );

    expect(status).toMatchObject({
      state: 'hard-blocked',
      tone: 'danger',
      icon: 'lock',
      summary: 'Update blocked — fix required.',
      detailsCollapsed: false,
      manualUpdateDisabled: true,
    });
  });

  it.each([
    ['manual', 'Update available — a policy condition will require confirmation.'],
    ['auto', 'Update available — auto-dispatch is filtered (manual works).'],
  ] as const)('reports a soft blocker in %s mode with the warning icon', (mode, summary) => {
    const status = deriveUpdateStatus(
      input(eligibility([blocker({ reason: 'snoozed', severity: 'soft' })]), { mode }),
    );

    expect(status).toMatchObject({
      state: 'soft-blocked',
      tone: 'warning',
      icon: 'warning',
      summary,
      detailsCollapsed: false,
      manualUpdateDisabled: false,
    });
  });

  it.each([
    ['manual', 'Update available — ready to apply manually.'],
    ['auto', 'Update available — eligible for automatic dispatch.'],
  ] as const)('reports a clear candidate in %s mode with the download icon', (mode, summary) => {
    const status = deriveUpdateStatus(input(eligibility(), { mode }));

    expect(status).toMatchObject({
      state: 'ready',
      tone: 'success',
      icon: 'cloud-download',
      summary,
      detailsCollapsed: false,
      manualUpdateDisabled: false,
    });
  });
});

describe('deriveUpdateStatus active operation handling', () => {
  it('hides only the active-operation row when the badge already shows it', () => {
    const status = deriveUpdateStatus(
      input(
        eligibility([
          blocker({ reason: 'active-operation', severity: 'hard' }),
          blocker({ reason: 'snoozed', severity: 'soft' }),
        ]),
        { hasActiveOperationBadge: true },
      ),
    );

    expect(status.state).toBe('in-progress');
    expect(status.conditions.map((condition) => condition.reason)).toEqual(['snoozed']);
  });

  it('keeps the active-operation row when there is no badge', () => {
    const status = deriveUpdateStatus(
      input(
        eligibility([
          blocker({ reason: 'snoozed', severity: 'soft' }),
          blocker({ reason: 'active-operation', severity: 'hard' }),
        ]),
      ),
    );

    expect(status.conditions.map((condition) => condition.reason)).toEqual([
      'active-operation',
      'snoozed',
    ]);
  });
});

describe('deriveUpdateStatus condition order', () => {
  const soft1 = blocker({ reason: 'snoozed', severity: 'soft' });
  const soft2 = blocker({ reason: 'skip-tag', severity: 'soft' });
  const hard1 = blocker({ reason: 'security-scan-blocked', severity: 'hard' });
  const hard2 = blocker({ reason: 'agent-mismatch', severity: 'hard' });

  it.each([
    ['soft first', [soft1, soft2, hard1, hard2]],
    ['hard first', [hard1, hard2, soft1, soft2]],
    ['interleaved', [soft1, hard1, soft2, hard2]],
    ['interleaved from the other side', [hard1, soft1, hard2, soft2]],
  ])('puts hard conditions before soft ones and keeps their order (%s)', (_label, blockers) => {
    const status = deriveUpdateStatus(input(eligibility(blockers)));

    expect(status.conditions.map((condition) => condition.reason)).toEqual([
      'security-scan-blocked',
      'agent-mismatch',
      'snoozed',
      'skip-tag',
    ]);
  });

  it('puts a lone hard condition ahead of a lone soft one in either input order', () => {
    const hardFirst = deriveUpdateStatus(input(eligibility([hard1, soft1])));
    const softFirst = deriveUpdateStatus(input(eligibility([soft1, hard1])));

    expect(hardFirst.conditions.map((condition) => condition.reason)).toEqual([
      'security-scan-blocked',
      'snoozed',
    ]);
    expect(softFirst.conditions.map((condition) => condition.reason)).toEqual([
      'security-scan-blocked',
      'snoozed',
    ]);
  });
});

describe('deriveUpdateStatus condition actions', () => {
  function actionFor(reason: UpdateBlocker['reason'], details?: Record<string, unknown>) {
    const status = deriveUpdateStatus(
      input(eligibility([blocker({ reason, severity: 'soft', details })])),
    );
    return status.conditions[0].action;
  }

  it('links a self-update blocker to the self-update docs', () => {
    expect(actionFor('self-update-unavailable')).toEqual({
      kind: 'external',
      label: 'Configure self-update',
      href: 'https://getdrydock.com/docs/configuration/self-update',
    });
  });

  it('links a threshold blocker to the eligibility reference', () => {
    expect(actionFor('threshold-not-reached')).toEqual({
      kind: 'external',
      label: 'Configure trigger threshold',
      href: ELIGIBILITY_DOCS,
    });
  });

  it('links a maintenance window blocker to the eligibility reference', () => {
    expect(actionFor('maintenance-window-closed')).toEqual({
      kind: 'external',
      label: 'Configure maintenance window',
      href: ELIGIBILITY_DOCS,
    });
  });

  it('links a disabled notification rule to the notification rules', () => {
    expect(actionFor('update-available-rule-disabled')).toEqual({
      kind: 'route',
      label: 'Open notification rules',
      to: { path: '/notifications' },
    });
  });

  describe('trigger-excluded', () => {
    it('opens the group editor only when the group excluded it and named itself', () => {
      expect(actionFor('trigger-excluded', { excludedBy: 'group', group: 'media' })).toEqual({
        kind: 'route',
        label: 'Edit group policy',
        to: { path: '/config', query: { tab: 'groupPolicies', group: 'media' } },
      });
    });

    it.each([
      ['a label excluded it', { excludedBy: 'label', group: 'media' }],
      ['the group is unnamed', { excludedBy: 'group' }],
      ['the group name is not text', { excludedBy: 'group', group: 7 }],
      ['there are no details', undefined],
    ])('points at the label docs when %s', (_label, details) => {
      expect(actionFor('trigger-excluded', details)).toEqual({
        kind: 'external',
        label: 'Configure trigger labels',
        href: ELIGIBILITY_DOCS,
      });
    });

    it('does not borrow the group editor for other reasons that carry group details', () => {
      const details = { excludedBy: 'group', group: 'media' };

      expect(actionFor('trigger-not-included', details)).toEqual({
        kind: 'external',
        label: 'Configure trigger labels',
        href: ELIGIBILITY_DOCS,
      });
      expect(actionFor('security-scan-blocked', details)).toEqual({
        kind: 'route',
        label: 'Review scan results',
        to: { path: '/security' },
      });
    });
  });
});

describe('deriveUpdateStatus maturity wording', () => {
  const clock = {
    clockStartAt: '2026-07-01T00:00:00.000Z',
    minAgeDays: 3,
    remainingMs: 86_400_000,
  };

  it.each([
    ['the clock start', { ...clock, clockStartAt: undefined }],
    ['the minimum age', { ...clock, minAgeDays: undefined }],
    ['the remaining time', { ...clock, remainingMs: undefined }],
    ['a clock start that is not text', { ...clock, clockStartAt: 20_260_701 }],
    ['a minimum age that is not a number', { ...clock, minAgeDays: '3' }],
    ['a remaining time that is not a number', { ...clock, remainingMs: '86400000' }],
  ])('falls back to the server message when %s is missing or malformed', (_label, details) => {
    const status = deriveUpdateStatus(
      input(
        eligibility([
          blocker({
            reason: 'maturity-not-reached',
            severity: 'soft',
            message: 'Server maturity message.',
            details,
          }),
        ]),
      ),
    );

    expect(status.conditions[0].body).toBe('Server maturity message.');
  });

  it('names the clock when every detail is present', () => {
    const status = deriveUpdateStatus(
      input(
        eligibility([
          blocker({
            reason: 'maturity-not-reached',
            severity: 'soft',
            message: 'Server maturity message.',
            details: clock,
          }),
        ]),
      ),
    );

    expect(status.conditions[0].body).toContain('1 more day until the 3-day minimum');
  });
});

describe('deriveUpdateStatus condition icons', () => {
  it.each([
    ['group-notify-only', 'hard', 'notifications'],
    ['security-scan-blocked', 'hard', 'security'],
    ['last-update-rolled-back', 'hard', 'restart'],
    ['rollback-container', 'hard', 'restart'],
    ['snoozed', 'soft', 'clock'],
    ['skip-tag', 'soft', 'skip-forward'],
    ['skip-digest', 'soft', 'skip-forward'],
    ['maturity-not-reached', 'soft', 'uptime'],
    ['maturity-releases-not-reached', 'soft', 'uptime'],
    ['maintenance-window-closed', 'soft', 'uptime'],
    ['update-available-rule-disabled', 'soft', 'notifications'],
    ['agent-mismatch', 'hard', 'triggers'],
    ['no-update-trigger-configured', 'hard', 'triggers'],
    ['threshold-not-reached', 'soft', 'triggers'],
    ['trigger-excluded', 'hard', 'triggers'],
    ['trigger-not-included', 'hard', 'triggers'],
    ['self-update-unavailable', 'hard', 'containers'],
  ] as const)('shows %s with the %s severity and the %s icon', (reason, severity, icon) => {
    const status = deriveUpdateStatus(input(eligibility([blocker({ reason, severity })])));

    expect(status.conditions[0]).toMatchObject({ reason, severity, icon });
  });
});

describe('useUpdateStatus', () => {
  it('derives the view model from the live input and the active locale', async () => {
    const newTag = ref<string | null>('1.2.3');
    let model!: { value: UpdateStatusViewModel };
    const Host = defineComponent({
      setup() {
        model = useUpdateStatus(() => ({
          container: {
            id: 'container-1',
            name: 'nginx',
            newTag: newTag.value,
            updateEligibility: eligibility(),
          },
          mode: 'manual',
        }));
        return () => null;
      },
    });
    const wrapper = mount(Host, { global: { plugins: [i18n] } });

    expect(model.value.state).toBe('ready');
    expect(model.value.summary).toBe('Update available — ready to apply manually.');

    newTag.value = null;
    await nextTick();

    expect(model.value.state).toBe('up-to-date');
    expect(model.value.summary).toBe('Up to date.');
    wrapper.unmount();
  });
});

describe('deriveUpdateStatus group manual ceiling', () => {
  const ceiling = (value: 'notify' | 'manual' | 'auto', source: 'group' | 'global' = 'group') =>
    eligibility([], { updateMode: { value, source, group: 'media' } });

  it('adds the group row with its icon, copy and editor link', () => {
    const status = deriveUpdateStatus(input(ceiling('manual')));

    expect(status.conditions).toEqual([
      {
        reason: 'group-manual-only',
        severity: 'soft',
        tone: 'info',
        icon: 'containers',
        heading: 'Group requires manual updates',
        body: "Group policy 'media' allows manual updates only. Drydock won't apply this one automatically.",
        action: {
          kind: 'route',
          label: 'Edit group policy',
          to: { path: '/config', query: { tab: 'groupPolicies', group: 'media' } },
        },
      },
    ]);
  });

  it('downgrades auto to manual wording but keeps notify as notify', () => {
    const auto = deriveUpdateStatus(input(ceiling('manual'), { mode: 'auto' }));
    expect(auto.summary).toBe('Update available — ready to apply manually.');

    const notify = deriveUpdateStatus(input(ceiling('manual'), { mode: 'notify' }));
    expect(notify.state).toBe('notify');
    expect(notify.detailsCollapsed).toBe(true);
  });

  it.each([
    ['a group that allows auto', ceiling('auto')],
    ['a group that is notify only', ceiling('notify')],
    ['a global manual mode', ceiling('manual', 'global')],
  ])('adds no group row and keeps auto for %s', (_label, updateEligibility) => {
    const status = deriveUpdateStatus(input(updateEligibility, { mode: 'auto' }));

    expect(status.conditions).toEqual([]);
    expect(status.summary).toBe('Update available — eligible for automatic dispatch.');
  });
});
