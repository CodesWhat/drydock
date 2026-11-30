import { i18n } from '@/boot/i18n';
import {
  deriveUpdateStatus,
  formatLiftCountdown,
  type UpdateStatusInput,
} from '@/composables/useUpdateStatus';
import type { UpdateBlocker, UpdateEligibility } from '@/types/container';
import { mapApiContainer } from '@/utils/container-mapper';

function blocker(overrides: Partial<UpdateBlocker> = {}): UpdateBlocker {
  return {
    reason: overrides.reason ?? 'snoozed',
    severity: overrides.severity,
    message: overrides.message ?? 'Policy condition.',
    actionable: overrides.actionable ?? true,
    actionHint: overrides.actionHint,
    liftableAt: overrides.liftableAt,
    details: overrides.details,
  };
}

function eligibility(blockers: UpdateBlocker[] = []): UpdateEligibility {
  return {
    eligible: blockers.length === 0,
    blockers,
    evaluatedAt: '2026-07-12T00:00:00.000Z',
  };
}

function input(overrides: Partial<UpdateStatusInput> = {}): UpdateStatusInput {
  return {
    container: {
      id: 'container-1',
      name: 'nginx',
      newTag: '1.2.3',
      newDigest: null,
      updateEligibility: eligibility(),
    },
    mode: 'manual',
    hasActiveOperationBadge: false,
    t: i18n.global.t,
    ...overrides,
  };
}

describe('deriveUpdateStatus', () => {
  it('explains a release-count hold without claiming that the update is waiting for more days', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '2.0.8',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-releases-not-reached',
              severity: 'soft',
              details: {
                evidenceAvailable: true,
                family: '2',
                earlierReleases: 1,
                requiredReleases: 2,
              },
            }),
          ]),
        },
      }),
    );
    expect(status.conditions[0]).toMatchObject({
      icon: 'uptime',
      body: 'Waiting for stable releases in family 2: 1 of 2 earlier releases available.',
      action: { kind: 'tab' },
    });
    expect(status.conditions[0].liftableAt).toBeUndefined();
  });

  it('shows the observed digest count for a floating tag held by channel history', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'tautulli',
          newTag: 'beta',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-releases-not-reached',
              severity: 'soft',
              details: {
                source: 'channel',
                evidenceAvailable: true,
                coldStart: false,
                successors: 2,
                requiredReleases: 3,
              },
            }),
          ]),
        },
      }),
    );
    expect(status.conditions[0]).toMatchObject({
      icon: 'uptime',
      body: 'Waiting for newer digests on this tag: 2 of 3 observed since the one running.',
    });
  });

  it('explains a channel cold start in its own words', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'tautulli',
          newTag: 'beta',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-releases-not-reached',
              severity: 'soft',
              details: {
                source: 'channel',
                evidenceAvailable: false,
                coldStart: true,
                successors: 0,
                requiredReleases: 3,
              },
            }),
          ]),
        },
      }),
    );
    expect(status.conditions[0].body).toBe(
      'Drydock has not seen the digest this container runs on its tag yet, so newer digests cannot be counted. Automatic updates are held.',
    );
  });

  it('explains unavailable release evidence separately from an unmet count', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: 'latest',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-releases-not-reached',
              severity: 'soft',
              details: { evidenceAvailable: false, requiredReleases: 2 },
            }),
          ]),
        },
      }),
    );
    expect(status.conditions[0].body).toBe(
      'Candidate release evidence is unavailable. Automatic updates are held.',
    );
  });
  it('describes an eligible manual update and allows its CTA', () => {
    const status = deriveUpdateStatus(input());

    expect(status.state).toBe('ready');
    expect(status.summary).toBe('Update available — ready to apply manually.');
    expect(status.manualUpdateDisabled).toBe(false);
    expect(status.conditions).toEqual([]);
  });

  it('treats a missing updateEligibility the same as an empty blockers list', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: undefined,
        },
      }),
    );

    expect(status.state).toBe('ready');
    expect(status.summary).toBe('Update available — ready to apply manually.');
    expect(status.manualUpdateDisabled).toBe(false);
    expect(status.conditions).toEqual([]);
  });

  it('describes automatic dispatch when auto mode is eligible', () => {
    const status = deriveUpdateStatus(input({ mode: 'auto' }));

    expect(status.summary).toBe('Update available — eligible for automatic dispatch.');
  });

  it('keeps hard blockers ahead of soft blockers and disables manual update', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({ reason: 'snoozed', severity: 'soft' }),
            blocker({
              reason: 'agent-mismatch',
              severity: 'hard',
              details: { triggerId: 'edge.docker.local' },
            }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('hard-blocked');
    expect(status.summary).toBe('Update blocked — fix required.');
    expect(status.manualUpdateDisabled).toBe(true);
    expect(status.conditions.map((condition) => condition.reason)).toEqual([
      'agent-mismatch',
      'snoozed',
    ]);
    expect(status.conditions[0].action).toEqual({
      kind: 'external',
      label: 'Configure trigger agent',
      href: 'https://getdrydock.com/docs/configuration/actions/update-eligibility#update-status-says-agent-mismatch',
    });
  });

  it('suppresses the active-operation condition when another operation badge is visible', () => {
    const status = deriveUpdateStatus(
      input({
        hasActiveOperationBadge: true,
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({ reason: 'active-operation', severity: 'hard' }),
          ]),
        },
      }),
    );

    expect(status.conditions).toEqual([]);
    expect(status.state).toBe('in-progress');
  });

  it('reports in progress from the external operation badge without a visible candidate', () => {
    const status = deriveUpdateStatus(
      input({
        hasActiveOperationBadge: true,
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: null,
          newDigest: null,
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('in-progress');
    expect(status.summary).toBe('Update in progress.');
    expect(status.hasUpdate).toBe(true);
  });

  it('collapses policy details and disables updates in notify mode', () => {
    const status = deriveUpdateStatus(
      input({
        mode: 'notify',
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([blocker({ reason: 'snoozed', severity: 'soft' })]),
        },
      }),
    );

    expect(status.state).toBe('notify');
    expect(status.summary).toBe("Notifications only — Drydock won't apply updates.");
    expect(status.detailsCollapsed).toBe(true);
    expect(status.manualUpdateDisabled).toBe(true);
  });

  it('keeps notify-only language even when eligibility contains a hard blocker', () => {
    const status = deriveUpdateStatus(
      input({
        mode: 'notify',
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([blocker({ reason: 'agent-mismatch', severity: 'hard' })]),
        },
      }),
    );

    expect(status.state).toBe('notify');
    expect(status.summary).toBe("Notifications only — Drydock won't apply updates.");
    expect(status.detailsCollapsed).toBe(true);
    expect(status.manualUpdateDisabled).toBe(true);
  });

  it('describes a soft-filtered automatic candidate without promising dispatch', () => {
    const status = deriveUpdateStatus(
      input({
        mode: 'auto',
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([blocker({ reason: 'snoozed', severity: 'soft' })]),
        },
      }),
    );

    expect(status.state).toBe('soft-blocked');
    expect(status.summary).toBe('Update available — auto-dispatch is filtered (manual works).');
  });

  it('maps policy, security, label, rollback, and trigger conditions to honest destinations', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({ reason: 'snoozed', severity: 'soft' }),
            blocker({ reason: 'security-scan-blocked', severity: 'hard' }),
            // Hard as of v1.7.0 (spec-6.0.1-action-policy.md slice 6) — see DEPRECATIONS.md.
            blocker({ reason: 'trigger-not-included', severity: 'hard' }),
            blocker({ reason: 'last-update-rolled-back', severity: 'hard' }),
            blocker({ reason: 'no-update-trigger-configured', severity: 'hard' }),
          ]),
        },
      }),
    );

    const actions = Object.fromEntries(
      status.conditions.map((condition) => [condition.reason, condition.action]),
    );
    expect(actions.snoozed).toEqual({
      kind: 'tab',
      label: 'Edit update policy',
      tab: 'actions',
      section: 'update-policy',
    });
    expect(actions['security-scan-blocked']).toEqual({
      kind: 'route',
      label: 'Review scan results',
      to: { path: '/security' },
    });
    expect(actions['trigger-not-included']).toEqual({
      kind: 'external',
      label: 'Configure trigger labels',
      href: 'https://getdrydock.com/docs/configuration/actions/update-eligibility#reasons-reference',
    });
    expect(actions['last-update-rolled-back']).toEqual({
      kind: 'route',
      label: 'View rollback context',
      to: {
        path: '/audit',
        query: { actions: 'rollback,auto-rollback', container: 'nginx' },
      },
    });
    expect(actions['no-update-trigger-configured']).toEqual({
      kind: 'external',
      label: 'Configure update triggers',
      href: 'https://getdrydock.com/docs/configuration/triggers',
    });
  });

  it.each([
    {
      label: 'snoozed tag',
      reason: 'snoozed' as const,
      result: { tag: '1.3.0' },
      updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.3.0' },
      updatePolicy: { snoozeUntil: '2099-07-13T00:00:00.000Z' },
    },
    {
      label: 'skipped tag',
      reason: 'skip-tag' as const,
      result: { tag: '1.3.0' },
      updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.3.0' },
      updatePolicy: { skipTags: ['1.3.0'] },
    },
    {
      label: 'skipped digest',
      reason: 'skip-digest' as const,
      result: { tag: '1.2.2', digest: 'sha256:new' },
      updateKind: { kind: 'digest', semverDiff: 'unknown', remoteValue: 'sha256:new' },
      updatePolicy: { skipDigests: ['sha256:new'] },
    },
  ])('preserves a mapper-backed $label update when tag and digest are hidden', (scenario) => {
    const mapped = mapApiContainer({
      id: 'container-1',
      name: 'nginx',
      status: 'running',
      watcher: 'local',
      agent: null,
      image: { name: 'nginx', tag: { value: '1.2.2' } },
      result: scenario.result,
      updateAvailable: false,
      updateKind: scenario.updateKind,
      updatePolicy: scenario.updatePolicy,
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T00:00:00.000Z',
        blockers: [
          {
            reason: scenario.reason,
            severity: 'soft',
            message: 'Snoozed until tomorrow.',
            actionable: true,
          },
        ],
      },
    });

    expect(mapped.newTag).toBeNull();
    expect(mapped.newDigest).toBeNull();
    const status = deriveUpdateStatus(input({ container: mapped }));
    expect(status.hasUpdate).toBe(true);
    expect(status.state).toBe('soft-blocked');
    expect(status.summary).not.toBe('Up to date.');
  });

  it('reports up to date without rendering no-update-available as a condition', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: null,
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('up-to-date');
    expect(status.summary).toBe('Up to date.');
    expect(status.conditions).toEqual([]);
    // No updateInsight on this container, so the insightNote ternary's second `&&`
    // operand is falsy even though the container is already up to date.
    expect(status.insightNote).toBeUndefined();
  });

  it('reports unknown when a registry error accompanies a negative update claim (#814, #808)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: null,
          registryError: 'registry unavailable',
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('unknown');
    expect(status.tone).toBe('warning');
    expect(status.summary).toBe('Update status unknown. The last check could not complete.');
    expect(status.hasUpdate).toBe(false);
  });

  it('still reports up to date when there is no registry error', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: null,
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('up-to-date');
    expect(status.summary).toBe('Up to date.');
  });

  it('never downgrades a genuine known update to unknown even when a registry error is also present (#814, #808)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          registryError: 'registry unavailable',
          updateEligibility: eligibility(),
        },
      }),
    );

    expect(status.hasUpdate).toBe(true);
    expect(status.state).not.toBe('unknown');
    expect(status.state).toBe('ready');
  });

  it('lets a registry error win over a pin-gate insight when both are present and there is no actionable update (#814, #808)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'immich-machine-learning',
          newTag: null,
          newDigest: null,
          registryError: 'registry unavailable',
          updateInsight: { tag: 'v3.0.2-openvino', kind: 'major' },
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('unknown');
    expect(status.summary).toBe('Update status unknown. The last check could not complete.');
  });

  it('describes a pinned-tag insight as newer-but-non-actionable (#498)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'immich-machine-learning',
          newTag: null,
          newDigest: null,
          updateInsight: { tag: 'v3.0.2-openvino', kind: 'major' },
          updateEligibility: eligibility([
            blocker({ reason: 'no-update-available', severity: 'hard', actionable: false }),
          ]),
        },
      }),
    );

    expect(status.state).toBe('insight');
    expect(status.summary).toBe('Newer version available — this tag is pinned.');
    expect(status.tone).toBe('info');
    expect(status.hasUpdate).toBe(false);
    expect(status.manualUpdateDisabled).toBe(true);
    expect(status.conditions).toEqual([]);
    expect(status.insightNote).toBe(
      "Newer version available: v3.0.2-openvino. This tag is pinned — drydock won't update it automatically.",
    );
  });

  it('omits the insight note once an update is actually actionable, even if updateInsight is still set', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateInsight: { tag: 'v3.0.2-openvino', kind: 'major' },
          updateEligibility: eligibility(),
        },
      }),
    );

    // hasUpdate true short-circuits the insightNote `&&` before updateInsight is
    // even considered — an actionable update takes precedence over the insight.
    expect(status.hasUpdate).toBe(true);
    expect(status.insightNote).toBeUndefined();
  });

  it('detects digest-only updates', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: null,
          newDigest: 'sha256:new',
          updateEligibility: eligibility(),
        },
      }),
    );

    expect(status.state).toBe('ready');
    expect(status.hasUpdate).toBe(true);
  });

  it.each([
    ['rollback-container', 'hard', 'danger', 'route'],
    ['active-operation', 'hard', 'info', 'tab'],
    ['security-scan-blocked', 'hard', 'danger', 'route'],
    ['last-update-rolled-back', 'hard', 'danger', 'route'],
    ['snoozed', 'soft', 'warning', 'tab'],
    ['skip-tag', 'soft', 'warning', 'tab'],
    ['skip-digest', 'soft', 'warning', 'tab'],
    ['maturity-not-reached', 'soft', 'warning', 'tab'],
    ['threshold-not-reached', 'soft', 'warning', 'external'],
    // trigger-excluded / trigger-not-included are hard as of v1.7.0
    // (spec-6.0.1-action-policy.md slice 6) — see DEPRECATIONS.md. `tone` follows
    // `severity` (hard -> danger) in toCondition(), so both columns moved together.
    ['trigger-excluded', 'hard', 'danger', 'external'],
    ['trigger-not-included', 'hard', 'danger', 'external'],
    ['agent-mismatch', 'hard', 'danger', 'external'],
    ['no-update-trigger-configured', 'hard', 'danger', 'external'],
    ['self-update-unavailable', 'hard', 'danger', 'external'],
    ['maintenance-window-closed', 'soft', 'warning', 'external'],
    ['update-available-rule-disabled', 'soft', 'warning', 'route'],
  ] as const)(
    'maps %s to a localized presentation and safe action',
    (reason, severity, tone, actionKind) => {
      const status = deriveUpdateStatus(
        input({
          container: {
            id: 'container-1',
            name: 'nginx',
            newTag: '1.2.3',
            updateEligibility: eligibility([
              blocker({ reason, severity, details: { triggerId: 'docker.local' } }),
            ]),
          },
        }),
      );
      const condition = status.conditions[0];

      expect(condition.heading).not.toBe(reason);
      expect(condition.icon).toBeTruthy();
      expect(condition.tone).toBe(tone);
      expect(condition.action?.kind).toBe(actionKind);
    },
  );

  it('explains the disabled Update Available rule in the UI language and links to the rules', () => {
    const status = deriveUpdateStatus(
      input({
        mode: 'auto',
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({ reason: 'update-available-rule-disabled', severity: 'soft' }),
          ]),
        },
      }),
    );
    const condition = status.conditions[0];

    expect(status.state).toBe('soft-blocked');
    expect(condition.body).toContain('Settings > Notifications > Update Available');
    expect(condition.body).not.toBe('Test message.');
    expect(condition.action).toMatchObject({ kind: 'route', to: { path: '/notifications' } });
  });

  it('composes the maturity condition body from a trusted-publishedAt clock (#display-honesty)', () => {
    const clockStartAt = '2026-07-18T00:00:00.000Z';
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-not-reached',
              severity: 'soft',
              message: 'Maturity policy requires updates to be at least 7 days old.',
              details: {
                minAgeDays: 7,
                clockSource: 'publishedAt',
                clockStartAt,
                remainingMs: 3 * 24 * 60 * 60 * 1000,
              },
            }),
          ]),
        },
      }),
    );

    const condition = status.conditions[0];
    const expectedDate = new Date(clockStartAt).toLocaleDateString();
    expect(condition.body).toBe(
      `Candidate published ${expectedDate} — 3 more days until the 7-day minimum`,
    );
  });

  it('composes the maturity condition body from an updateDetectedAt clock, singular day remaining (#display-honesty)', () => {
    const clockStartAt = '2026-07-19T00:00:00.000Z';
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-not-reached',
              severity: 'soft',
              message: 'Maturity policy requires updates to be at least 7 days old.',
              details: {
                minAgeDays: 7,
                clockSource: 'detectedAt',
                clockStartAt,
                remainingMs: 12 * 60 * 60 * 1000,
              },
            }),
          ]),
        },
      }),
    );

    const condition = status.conditions[0];
    const expectedDate = new Date(clockStartAt).toLocaleDateString();
    expect(condition.body).toBe(
      `Candidate detected ${expectedDate} — 1 more day until the 7-day minimum`,
    );
  });

  it('falls back to the plain blocker message when maturity clock details are absent (#display-honesty)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-not-reached',
              severity: 'soft',
              message: 'Maturity policy requires updates to be at least 7 days old.',
              details: { minAgeDays: 7 },
            }),
          ]),
        },
      }),
    );

    const condition = status.conditions[0];
    expect(condition.body).toBe('Maturity policy requires updates to be at least 7 days old.');
  });

  it('falls back to the plain blocker message when details is entirely absent, not just missing fields (#display-honesty)', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: eligibility([
            blocker({
              reason: 'maturity-not-reached',
              severity: 'soft',
              message: 'Maturity policy requires updates to be at least 7 days old.',
            }),
          ]),
        },
      }),
    );

    const condition = status.conditions[0];
    expect(condition.body).toBe('Maturity policy requires updates to be at least 7 days old.');
  });

  it('surfaces the Auto badge when actionPolicy resolves to auto', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            ...eligibility(),
            actionPolicy: { state: 'auto', triggerId: 'docker.update' },
          },
        },
      }),
    );

    expect(status.actionPolicyBadge).toEqual({
      state: 'auto',
      tone: 'success',
      label: 'Auto',
      tooltip:
        "Drydock will apply this update automatically once it's detected — no manual click needed.",
    });
  });

  it('surfaces a neutral Manual badge when actionPolicy resolves to manual', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            ...eligibility(),
            actionPolicy: { state: 'manual', triggerId: 'docker.update' },
          },
        },
      }),
    );

    expect(status.actionPolicyBadge).toEqual({
      state: 'manual',
      tone: 'neutral',
      label: 'Manual',
      tooltip: "This update can be applied manually, but won't fire automatically.",
    });
  });

  it('surfaces a danger Blocked badge without adding a second condition row', () => {
    const status = deriveUpdateStatus(
      input({
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            ...eligibility(),
            actionPolicy: { state: 'blocked', reason: 'excluded', triggerId: 'docker.update' },
          },
        },
      }),
    );

    expect(status.actionPolicyBadge).toMatchObject({
      state: 'blocked',
      tone: 'danger',
      label: 'Blocked',
    });
    expect(status.conditions).toHaveLength(0);
  });

  it('omits the action policy badge when there is no actionPolicy at all', () => {
    const status = deriveUpdateStatus(input());

    expect(status.actionPolicyBadge).toBeUndefined();
  });

  it('formats a live lift countdown without dropping the exact date', () => {
    expect(
      formatLiftCountdown('2026-07-18T12:00:00.000Z', Date.parse('2026-07-12T12:00:00.000Z')),
    ).toBe('6d 0h 0m');
    expect(
      formatLiftCountdown('2026-07-12T13:05:00.000Z', Date.parse('2026-07-12T12:00:00.000Z')),
    ).toBe('1h 5m');
    expect(
      formatLiftCountdown('2026-07-12T12:05:00.000Z', Date.parse('2026-07-12T12:00:00.000Z')),
    ).toBe('5m');
    expect(
      formatLiftCountdown('not-a-date', Date.parse('2026-07-12T12:00:00.000Z')),
    ).toBeUndefined();
  });

  describe('group action rules (spec 7.3 slice 3b)', () => {
    function groupContainer(updateEligibility: UpdateEligibility): UpdateStatusInput['container'] {
      return { id: 'container-1', name: 'nginx', newTag: '1.2.3', updateEligibility };
    }

    const notifyOnly = blocker({
      reason: 'group-notify-only',
      severity: 'hard',
      message: "Group policy 'payments' allows notifications only.",
      details: { group: 'payments', policyId: 'p1' },
    });

    it('renders group-notify-only as a hard condition, disables the CTA and links to the group editor', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer({
            ...eligibility([notifyOnly]),
            updateMode: { value: 'notify', source: 'group', group: 'payments' },
          }),
        }),
      );

      expect(status.state).toBe('hard-blocked');
      expect(status.manualUpdateDisabled).toBe(true);
      const condition = status.conditions[0];
      expect(condition.reason).toBe('group-notify-only');
      expect(condition.severity).toBe('hard');
      expect(condition.tone).toBe('danger');
      expect(condition.heading).toBe('Group allows notifications only');
      expect(condition.body).toBe("Group policy 'payments' allows notifications only.");
      expect(condition.action).toEqual({
        kind: 'route',
        label: 'Edit group policy',
        to: { path: '/config', query: { tab: 'groupPolicies', group: 'payments' } },
      });
    });

    it('treats a group-notify-only blocker without severity as hard', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer(eligibility([{ ...notifyOnly, severity: undefined }])),
        }),
      );
      expect(status.manualUpdateDisabled).toBe(true);
    });

    it('offers no group link when the blocker carries no group name', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer(eligibility([{ ...notifyOnly, details: undefined }])),
        }),
      );
      expect(status.conditions[0].action).toBeUndefined();
    });

    it('links a group-attributed trigger exclusion to the group editor instead of the labels docs', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer(
            eligibility([
              blocker({
                reason: 'trigger-excluded',
                severity: 'hard',
                details: { excludedBy: 'group', group: 'payments', triggerId: 'docker.local' },
              }),
            ]),
          ),
        }),
      );
      expect(status.conditions[0].action).toEqual({
        kind: 'route',
        label: 'Edit group policy',
        to: { path: '/config', query: { tab: 'groupPolicies', group: 'payments' } },
      });
    });

    it('keeps the labels docs link for a label-attributed trigger exclusion', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer(
            eligibility([
              blocker({
                reason: 'trigger-excluded',
                severity: 'hard',
                details: { excludedBy: 'label', triggerId: 'docker.local' },
              }),
            ]),
          ),
        }),
      );
      expect(status.conditions[0].action?.kind).toBe('external');
    });

    it('keeps the labels docs link for a group-attributed exclusion without a group name', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer(
            eligibility([
              blocker({
                reason: 'trigger-excluded',
                severity: 'hard',
                details: { excludedBy: 'group' },
              }),
            ]),
          ),
        }),
      );
      expect(status.conditions[0].action?.kind).toBe('external');
    });

    it('marks a security fast lane candidate without turning it into a blocker', () => {
      const fastLane: UpdateEligibility = {
        ...eligibility(),
        securityFastLane: {
          fixedIds: ['CVE-2026-1', 'GHSA-aaaa'],
          fixedCount: 5,
          fixedCritical: 1,
          fixedHigh: 4,
          bypassedHolds: ['snoozed'],
        },
      };
      const status = deriveUpdateStatus(
        input({ mode: 'auto', container: groupContainer(fastLane) }),
      );

      expect(status.state).toBe('ready');
      expect(status.conditions).toHaveLength(1);
      expect(status.conditions[0]).toMatchObject({
        reason: 'security-fast-lane',
        severity: 'soft',
        tone: 'info',
        icon: 'security',
        heading: 'Security fast lane',
        body: "Fixes 5 critical or high vulnerabilities in the running image (CVE-2026-1, GHSA-aaaa, …). Snooze, maturity and maintenance window holds don't apply.",
      });
    });

    it('lists every fixed ID without an ellipsis when none were cut', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer({
            ...eligibility(),
            securityFastLane: {
              fixedIds: ['CVE-1'],
              fixedCount: 1,
              fixedCritical: 1,
              fixedHigh: 0,
              bypassedHolds: [],
            },
          }),
        }),
      );
      expect(status.conditions[0].body).toContain('(CVE-1).');
    });

    it('does not show the marker when there is no update to explain', () => {
      const status = deriveUpdateStatus(
        input({
          container: {
            id: 'c',
            name: 'nginx',
            newTag: null,
            updateEligibility: {
              ...eligibility(),
              securityFastLane: {
                fixedIds: ['CVE-1'],
                fixedCount: 1,
                fixedCritical: 1,
                fixedHigh: 0,
                bypassedHolds: [],
              },
            },
          },
        }),
      );
      expect(status.conditions).toHaveLength(0);
    });

    const groupManual: UpdateEligibility = {
      ...eligibility(),
      actionPolicy: { state: 'auto', triggerId: 'docker.update' },
      updateMode: { value: 'manual', source: 'group', group: 'payments' },
    };

    it('explains a group manual ceiling with a condition row, no Auto badge and manual summary', () => {
      const status = deriveUpdateStatus(
        input({ mode: 'auto', container: groupContainer(groupManual) }),
      );

      expect(status.state).toBe('ready');
      expect(status.summary).toBe('Update available — ready to apply manually.');
      expect(status.manualUpdateDisabled).toBe(false);
      expect(status.actionPolicyBadge).toBeUndefined();
      expect(status.conditions).toHaveLength(1);
      expect(status.conditions[0]).toMatchObject({
        reason: 'group-manual-only',
        severity: 'soft',
        tone: 'info',
        heading: 'Group requires manual updates',
        body: "Group policy 'payments' allows manual updates only. Drydock won't apply this one automatically.",
        action: {
          kind: 'route',
          label: 'Edit group policy',
          to: { path: '/config', query: { tab: 'groupPolicies', group: 'payments' } },
        },
      });
    });

    it('downgrades the filtered summary to manual wording under a group manual ceiling', () => {
      const status = deriveUpdateStatus(
        input({
          mode: 'auto',
          container: groupContainer({
            ...groupManual,
            blockers: [blocker({ reason: 'snoozed', severity: 'soft' })],
          }),
        }),
      );
      expect(status.state).toBe('soft-blocked');
      expect(status.summary).toBe(
        'Update available — a policy condition will require confirmation.',
      );
    });

    it('lists the manual-group condition after the real blockers', () => {
      const status = deriveUpdateStatus(
        input({
          mode: 'manual',
          container: groupContainer({
            ...groupManual,
            blockers: [blocker({ reason: 'snoozed', severity: 'soft' })],
          }),
        }),
      );
      expect(status.conditions.map((condition) => condition.reason)).toEqual([
        'snoozed',
        'group-manual-only',
      ]);
    });

    it('omits the manual-group condition when there is no update to apply', () => {
      const status = deriveUpdateStatus(
        input({
          mode: 'auto',
          container: { id: 'c', name: 'nginx', newTag: null, updateEligibility: groupManual },
        }),
      );
      expect(status.hasUpdate).toBe(false);
      expect(status.conditions).toEqual([]);
    });

    it('omits the manual-group condition without a group name', () => {
      const status = deriveUpdateStatus(
        input({
          container: groupContainer({
            ...groupManual,
            updateMode: { value: 'manual', source: 'group' },
          }),
        }),
      );
      expect(status.conditions).toEqual([]);
    });

    it('ignores a global-sourced manual updateMode', () => {
      const status = deriveUpdateStatus(
        input({
          mode: 'manual',
          container: groupContainer({
            ...eligibility(),
            updateMode: { value: 'manual', source: 'global' },
          }),
        }),
      );
      expect(status.conditions).toEqual([]);
    });

    it('keeps the Auto badge when the group does not restrict', () => {
      const status = deriveUpdateStatus(
        input({
          mode: 'auto',
          container: groupContainer({
            ...eligibility(),
            actionPolicy: { state: 'auto', triggerId: 'docker.update' },
            updateMode: { value: 'auto', source: 'global' },
          }),
        }),
      );
      expect(status.actionPolicyBadge?.state).toBe('auto');
      expect(status.summary).toBe('Update available — eligible for automatic dispatch.');
    });
  });
});
