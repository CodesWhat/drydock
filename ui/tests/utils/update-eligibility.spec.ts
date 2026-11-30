import type { UpdateBlocker, UpdateEligibility } from '@/types/container';
import { mapApiContainer } from '@/utils/container-mapper';
import {
  BLOCKER_SEVERITY,
  findBackendMaturityBlocked,
  findBackendReleaseMaturityBlocker,
  findMaturityLiftableAt,
  formatReleaseMaturityMessage,
  getHardBlockers,
  getPrimaryHardBlocker,
  getPrimarySoftBlocker,
  getSoftBlockers,
  hasHardBlocker,
  hasRawUpdateCandidate,
  hasSoftBlocker,
  primaryBlockerForButton,
  severityOf,
  updateButtonState,
} from '@/utils/update-eligibility';

function makeBlocker(overrides: Partial<UpdateBlocker> = {}): UpdateBlocker {
  return {
    reason: overrides.reason ?? 'no-update-available',
    message: overrides.message ?? 'No update available.',
    actionable: overrides.actionable ?? false,
    severity: overrides.severity,
    actionHint: overrides.actionHint,
    liftableAt: overrides.liftableAt,
    details: overrides.details,
  };
}

function makeEligibility(overrides: Partial<UpdateEligibility> = {}): UpdateEligibility {
  return {
    eligible: overrides.eligible ?? false,
    blockers: overrides.blockers ?? [],
    evaluatedAt: overrides.evaluatedAt ?? '2026-04-27T00:00:00.000Z',
  };
}

describe('BLOCKER_SEVERITY', () => {
  it('maps hard blockers correctly', () => {
    expect(BLOCKER_SEVERITY['no-update-available']).toBe('hard');
    expect(BLOCKER_SEVERITY['rollback-container']).toBe('hard');
    expect(BLOCKER_SEVERITY['active-operation']).toBe('hard');
    expect(BLOCKER_SEVERITY['security-scan-blocked']).toBe('hard');
    expect(BLOCKER_SEVERITY['last-update-rolled-back']).toBe('hard');
    expect(BLOCKER_SEVERITY['agent-mismatch']).toBe('hard');
    expect(BLOCKER_SEVERITY['no-update-trigger-configured']).toBe('hard');
    expect(BLOCKER_SEVERITY['self-update-unavailable']).toBe('hard');
    // Hard as of v1.7.0 (spec-6.0.1-action-policy.md slice 6) — see DEPRECATIONS.md.
    expect(BLOCKER_SEVERITY['trigger-excluded']).toBe('hard');
    expect(BLOCKER_SEVERITY['trigger-not-included']).toBe('hard');
    // Hard as of spec 7.3 slice 2a: a group policy that allows notifications only.
    expect(BLOCKER_SEVERITY['group-notify-only']).toBe('hard');
  });

  it('maps soft blockers correctly', () => {
    expect(BLOCKER_SEVERITY.snoozed).toBe('soft');
    expect(BLOCKER_SEVERITY['skip-tag']).toBe('soft');
    expect(BLOCKER_SEVERITY['skip-digest']).toBe('soft');
    expect(BLOCKER_SEVERITY['maturity-not-reached']).toBe('soft');
    expect(BLOCKER_SEVERITY['threshold-not-reached']).toBe('soft');
    expect(BLOCKER_SEVERITY['maintenance-window-closed']).toBe('soft');
    expect(BLOCKER_SEVERITY['update-available-rule-disabled']).toBe('soft');
  });
});

describe('severityOf', () => {
  it('returns explicit severity when set', () => {
    const blocker = makeBlocker({ reason: 'snoozed', severity: 'hard' });
    expect(severityOf(blocker)).toBe('hard');
  });

  it('falls back to BLOCKER_SEVERITY map when severity is not set', () => {
    const hard = makeBlocker({ reason: 'active-operation' });
    expect(severityOf(hard)).toBe('hard');

    const soft = makeBlocker({ reason: 'threshold-not-reached' });
    expect(severityOf(soft)).toBe('soft');
  });

  it('defaults to hard for an unknown reason not in the map', () => {
    const blocker = {
      reason: 'unknown-future-reason' as UpdateBlocker['reason'],
      message: '',
      actionable: false,
    };
    expect(severityOf(blocker)).toBe('hard');
  });
});

describe('getHardBlockers', () => {
  it('returns empty array when eligibility is undefined', () => {
    expect(getHardBlockers(undefined)).toEqual([]);
  });

  it('returns empty array when blockers is empty', () => {
    expect(getHardBlockers(makeEligibility())).toEqual([]);
  });

  it('returns only hard-severity blockers', () => {
    const hard = makeBlocker({ reason: 'active-operation' });
    const soft = makeBlocker({ reason: 'snoozed' });
    const result = getHardBlockers(makeEligibility({ blockers: [hard, soft] }));
    expect(result).toHaveLength(1);
    expect(result[0].reason).toBe('active-operation');
  });

  it('respects explicit severity over map', () => {
    const promoted = makeBlocker({ reason: 'snoozed', severity: 'hard' });
    const result = getHardBlockers(makeEligibility({ blockers: [promoted] }));
    expect(result).toHaveLength(1);
  });
});

describe('getSoftBlockers', () => {
  it('returns empty array when eligibility is undefined', () => {
    expect(getSoftBlockers(undefined)).toEqual([]);
  });

  it('returns empty array when blockers is empty', () => {
    expect(getSoftBlockers(makeEligibility())).toEqual([]);
  });

  it('returns only soft-severity blockers', () => {
    const hard = makeBlocker({ reason: 'rollback-container' });
    const soft = makeBlocker({ reason: 'skip-tag' });
    const result = getSoftBlockers(makeEligibility({ blockers: [hard, soft] }));
    expect(result).toHaveLength(1);
    expect(result[0].reason).toBe('skip-tag');
  });

  it('respects explicit severity over map', () => {
    const demoted = makeBlocker({ reason: 'security-scan-blocked', severity: 'soft' });
    const result = getSoftBlockers(makeEligibility({ blockers: [demoted] }));
    expect(result).toHaveLength(1);
  });
});

describe('hasHardBlocker', () => {
  it('returns false when eligibility is undefined', () => {
    expect(hasHardBlocker(undefined)).toBe(false);
  });

  it('returns false when blockers is empty', () => {
    expect(hasHardBlocker(makeEligibility())).toBe(false);
  });

  it('returns false when there are only soft blockers', () => {
    const soft = makeBlocker({ reason: 'snoozed' });
    expect(hasHardBlocker(makeEligibility({ blockers: [soft] }))).toBe(false);
  });

  it('returns true when at least one hard blocker exists', () => {
    const hard = makeBlocker({ reason: 'agent-mismatch' });
    const soft = makeBlocker({ reason: 'snoozed' });
    expect(hasHardBlocker(makeEligibility({ blockers: [hard, soft] }))).toBe(true);
  });
});

describe('hasSoftBlocker', () => {
  it('returns false when eligibility is undefined', () => {
    expect(hasSoftBlocker(undefined)).toBe(false);
  });

  it('returns false when blockers is empty', () => {
    expect(hasSoftBlocker(makeEligibility())).toBe(false);
  });

  it('returns false when there are only hard blockers', () => {
    const hard = makeBlocker({ reason: 'no-update-trigger-configured' });
    expect(hasSoftBlocker(makeEligibility({ blockers: [hard] }))).toBe(false);
  });

  it('returns true when at least one soft blocker exists', () => {
    const hard = makeBlocker({ reason: 'rollback-container' });
    const soft = makeBlocker({ reason: 'maturity-not-reached' });
    expect(hasSoftBlocker(makeEligibility({ blockers: [hard, soft] }))).toBe(true);
  });
});

describe('getPrimaryHardBlocker', () => {
  it('returns undefined when eligibility is undefined', () => {
    expect(getPrimaryHardBlocker(undefined)).toBeUndefined();
  });

  it('returns undefined when blockers is empty', () => {
    expect(getPrimaryHardBlocker(makeEligibility())).toBeUndefined();
  });

  it('returns undefined when there are only soft blockers', () => {
    const soft = makeBlocker({ reason: 'skip-digest' });
    expect(getPrimaryHardBlocker(makeEligibility({ blockers: [soft] }))).toBeUndefined();
  });

  it('returns the first hard blocker in array order', () => {
    const first = makeBlocker({ reason: 'active-operation' });
    const second = makeBlocker({ reason: 'security-scan-blocked' });
    const soft = makeBlocker({ reason: 'snoozed' });
    const result = getPrimaryHardBlocker(makeEligibility({ blockers: [soft, first, second] }));
    expect(result?.reason).toBe('active-operation');
  });
});

describe('getPrimarySoftBlocker', () => {
  it('returns undefined when eligibility is undefined', () => {
    expect(getPrimarySoftBlocker(undefined)).toBeUndefined();
  });

  it('returns undefined when blockers is empty', () => {
    expect(getPrimarySoftBlocker(makeEligibility())).toBeUndefined();
  });

  it('returns undefined when there are only hard blockers', () => {
    const hard = makeBlocker({ reason: 'no-update-available' });
    expect(getPrimarySoftBlocker(makeEligibility({ blockers: [hard] }))).toBeUndefined();
  });

  it('returns the first soft blocker in array order', () => {
    const hard = makeBlocker({ reason: 'rollback-container' });
    const first = makeBlocker({ reason: 'threshold-not-reached' });
    const second = makeBlocker({ reason: 'snoozed' });
    const result = getPrimarySoftBlocker(makeEligibility({ blockers: [hard, first, second] }));
    expect(result?.reason).toBe('threshold-not-reached');
  });
});

describe('updateButtonState', () => {
  it('locks the button for a group-notify-only blocker that carries no severity', () => {
    const eligibility = {
      eligible: false,
      evaluatedAt: '2026-07-12T00:00:00.000Z',
      blockers: [
        {
          reason: 'group-notify-only' as const,
          message: "Group policy 'payments' allows notifications only.",
          actionable: true,
        },
      ],
    };
    expect(updateButtonState(eligibility, true)).toBe('hard');
  });

  it('returns none when hasNewTag is false regardless of eligibility', () => {
    expect(updateButtonState(undefined, false)).toBe('none');
    const withHard = makeEligibility({ blockers: [makeBlocker({ reason: 'agent-mismatch' })] });
    expect(updateButtonState(withHard, false)).toBe('none');
    const withSoft = makeEligibility({
      blockers: [makeBlocker({ reason: 'threshold-not-reached' })],
    });
    expect(updateButtonState(withSoft, false)).toBe('none');
  });

  it('returns ready when eligibility is undefined and there is a new tag', () => {
    expect(updateButtonState(undefined, true)).toBe('ready');
  });

  it('returns ready when eligibility has no blockers', () => {
    expect(updateButtonState(makeEligibility({ blockers: [] }), true)).toBe('ready');
  });

  it('returns hard when there is a hard blocker', () => {
    const eligibility = makeEligibility({ blockers: [makeBlocker({ reason: 'agent-mismatch' })] });
    expect(updateButtonState(eligibility, true)).toBe('hard');
  });

  it('returns soft when there are only soft blockers', () => {
    const eligibility = makeEligibility({
      blockers: [makeBlocker({ reason: 'threshold-not-reached' })],
    });
    expect(updateButtonState(eligibility, true)).toBe('soft');
  });

  it('hard takes precedence over soft when both are present', () => {
    const eligibility = makeEligibility({
      blockers: [
        makeBlocker({ reason: 'threshold-not-reached' }),
        makeBlocker({ reason: 'agent-mismatch' }),
      ],
    });
    expect(updateButtonState(eligibility, true)).toBe('hard');
  });

  it('suppresses soft to ready when hasActiveOperationBadge is true', () => {
    const eligibility = makeEligibility({
      blockers: [makeBlocker({ reason: 'threshold-not-reached' })],
    });
    expect(updateButtonState(eligibility, true, true)).toBe('ready');
  });

  it('does not suppress hard to ready when hasActiveOperationBadge is true', () => {
    const eligibility = makeEligibility({
      blockers: [makeBlocker({ reason: 'agent-mismatch' })],
    });
    expect(updateButtonState(eligibility, true, true)).toBe('hard');
  });

  it('suppresses every update action in notify mode', () => {
    const soft = makeEligibility({
      blockers: [makeBlocker({ reason: 'threshold-not-reached' })],
    });
    const hard = makeEligibility({ blockers: [makeBlocker({ reason: 'agent-mismatch' })] });

    expect(updateButtonState(undefined, true, false, 'notify')).toBe('none');
    expect(updateButtonState(soft, true, false, 'notify')).toBe('none');
    expect(updateButtonState(hard, true, false, 'notify')).toBe('none');
  });
});

describe('hasRawUpdateCandidate', () => {
  it('detects ordinary tag and digest candidates', () => {
    expect(hasRawUpdateCandidate({ newTag: '2.0.0' })).toBe(true);
    expect(hasRawUpdateCandidate({ newDigest: 'sha256:new' })).toBe(true);
    expect(hasRawUpdateCandidate({ newTag: null, newDigest: null })).toBe(false);
  });

  it('#498: does not promote updateInsight into the manual-update path', () => {
    const pinnedWithInsight = {
      newTag: null,
      newDigest: null,
      updateInsight: { tag: 'v2.0.0', kind: 'minor' as const },
      updateEligibility: undefined,
    };

    const hasCandidate = hasRawUpdateCandidate(pinnedWithInsight);
    expect(hasCandidate).toBe(false);
    expect(updateButtonState(pinnedWithInsight.updateEligibility, hasCandidate)).toBe('none');
  });

  it.each([
    {
      reason: 'snoozed' as const,
      result: { tag: '1.26' },
      updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
      updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' },
    },
    {
      reason: 'skip-tag' as const,
      result: { tag: '1.26' },
      updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
      updatePolicy: { skipTags: ['1.26'] },
    },
    {
      reason: 'skip-digest' as const,
      result: { digest: 'sha256:new' },
      updateKind: { kind: 'digest', semverDiff: 'unknown', remoteValue: 'sha256:new' },
      updatePolicy: { skipDigests: ['sha256:new'] },
    },
  ])('detects a mapper-backed suppressed $reason candidate', (scenario) => {
    const mapped = mapApiContainer({
      id: 'c1',
      name: 'nginx',
      status: 'running',
      watcher: 'local',
      image: { name: 'nginx', tag: { value: '1.25' } },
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
            message: 'Policy suppressed candidate.',
            actionable: true,
          },
        ],
      },
    });

    expect(mapped.newTag).toBeNull();
    expect(mapped.newDigest).toBeNull();
    expect(hasRawUpdateCandidate(mapped)).toBe(true);
  });

  it('does not treat the internal no-update blocker as a candidate', () => {
    expect(
      hasRawUpdateCandidate({
        updateEligibility: makeEligibility({
          blockers: [makeBlocker({ reason: 'no-update-available' })],
        }),
      }),
    ).toBe(false);
  });
});

describe('findBackendMaturityBlocked', () => {
  it('ignores malformed release blocker payloads when building policy tooltips', () => {
    for (const updateEligibility of [
      undefined,
      'invalid',
      {},
      { blockers: 'invalid' },
      {
        blockers: [
          null,
          'invalid',
          { reason: 'maturity-not-reached' },
          { reason: 'maturity-releases-not-reached' },
        ],
      },
    ]) {
      expect(findBackendReleaseMaturityBlocker({ updateEligibility })).toBeUndefined();
    }
  });

  it('keeps the server message when release details are absent or incomplete', () => {
    for (const details of [
      undefined,
      {},
      { evidenceAvailable: true },
      { evidenceAvailable: true, family: '2', earlierReleases: '1', requiredReleases: 2 },
      { evidenceAvailable: true, family: '2', earlierReleases: 1, requiredReleases: '2' },
    ]) {
      expect(
        formatReleaseMaturityMessage(
          makeBlocker({ message: 'Waiting for release data', details }),
          (key) => key,
        ),
      ).toBe('Waiting for release data');
    }
  });
  it('keeps the server message when channel details are incomplete', () => {
    for (const details of [
      { source: 'channel', evidenceAvailable: true },
      { source: 'channel', evidenceAvailable: true, successors: '1', requiredReleases: 3 },
      { source: 'channel', evidenceAvailable: true, successors: 1, requiredReleases: '3' },
    ]) {
      expect(
        formatReleaseMaturityMessage(
          makeBlocker({ message: 'Waiting for digests', details }),
          (key) => key,
        ),
      ).toBe('Waiting for digests');
    }
  });
  it('words a channel count from the blocker details without re-deriving it', () => {
    const t = (key: string, values?: Record<string, string | number>) =>
      `${key}:${values?.count}/${values?.required}`;
    expect(
      formatReleaseMaturityMessage(
        makeBlocker({
          details: {
            source: 'channel',
            evidenceAvailable: true,
            coldStart: false,
            successors: 2,
            requiredReleases: 3,
          },
        }),
        t,
      ),
    ).toBe('containerComponents.updateStatus.releaseMaturityChannelCount:2/3');
  });
  it('words a channel cold start as its own state, not as generic missing evidence', () => {
    expect(
      formatReleaseMaturityMessage(
        makeBlocker({
          details: {
            source: 'channel',
            evidenceAvailable: false,
            coldStart: true,
            successors: 0,
            requiredReleases: 3,
          },
        }),
        (key) => key,
      ),
    ).toBe('containerComponents.updateStatus.releaseMaturityChannelColdStart');
  });
  it('recognizes release-count holds and preserves their manual soft bypass on older payloads', () => {
    const blocker = makeBlocker({
      reason: 'maturity-releases-not-reached' as never,
      severity: undefined,
    });
    expect(
      findBackendMaturityBlocked({ updateEligibility: makeEligibility({ blockers: [blocker] }) }),
    ).toBe(true);
    expect(severityOf(blocker)).toBe('soft');
  });
  it('returns undefined when updateEligibility is absent', () => {
    expect(findBackendMaturityBlocked({})).toBeUndefined();
  });

  it('returns undefined when updateEligibility is not an object', () => {
    expect(findBackendMaturityBlocked({ updateEligibility: 'nope' })).toBeUndefined();
    expect(findBackendMaturityBlocked({ updateEligibility: null })).toBeUndefined();
  });

  it('returns undefined when blockers is not an array', () => {
    expect(findBackendMaturityBlocked({ updateEligibility: { blockers: 'nope' } })).toBeUndefined();
  });

  it('returns true when a blocker has reason maturity-not-reached', () => {
    expect(
      findBackendMaturityBlocked({
        updateEligibility: makeEligibility({
          blockers: [makeBlocker({ reason: 'maturity-not-reached' })],
        }),
      }),
    ).toBe(true);
  });

  it('returns false when blockers exist but none match maturity-not-reached', () => {
    expect(
      findBackendMaturityBlocked({
        updateEligibility: makeEligibility({ blockers: [makeBlocker({ reason: 'snoozed' })] }),
      }),
    ).toBe(false);
  });

  it('ignores malformed blocker entries (null / non-object) while checking the rest', () => {
    expect(
      findBackendMaturityBlocked({
        updateEligibility: {
          eligible: false,
          evaluatedAt: '2026-07-20T00:00:00.000Z',
          blockers: [null, 'not-an-object', { reason: 'maturity-not-reached' }],
        },
      }),
    ).toBe(true);
  });

  it('accepts a typed container shape with an updateEligibility field', () => {
    const container: { updateEligibility?: UpdateEligibility } = {
      updateEligibility: makeEligibility({
        blockers: [makeBlocker({ reason: 'maturity-not-reached' })],
      }),
    };
    expect(findBackendMaturityBlocked(container)).toBe(true);
  });
});

describe('primaryBlockerForButton', () => {
  it('returns undefined when eligibility is undefined', () => {
    expect(primaryBlockerForButton(undefined)).toBeUndefined();
  });

  it('returns undefined when there are no blockers', () => {
    expect(primaryBlockerForButton(makeEligibility({ blockers: [] }))).toBeUndefined();
  });

  it('returns the primary hard blocker when one exists', () => {
    const hard = makeBlocker({ reason: 'agent-mismatch', message: 'Agent mismatch.' });
    const soft = makeBlocker({ reason: 'snoozed', message: 'Snoozed.' });
    const result = primaryBlockerForButton(makeEligibility({ blockers: [hard, soft] }));
    expect(result?.reason).toBe('agent-mismatch');
  });

  it('returns the primary soft blocker when only soft blockers exist', () => {
    const first = makeBlocker({
      reason: 'threshold-not-reached',
      message: 'Threshold not reached.',
    });
    const second = makeBlocker({ reason: 'snoozed', message: 'Snoozed.' });
    const result = primaryBlockerForButton(makeEligibility({ blockers: [first, second] }));
    expect(result?.reason).toBe('threshold-not-reached');
  });

  it('hard takes precedence over soft when both are present', () => {
    const soft = makeBlocker({ reason: 'snoozed' });
    const hard = makeBlocker({ reason: 'security-scan-blocked' });
    const result = primaryBlockerForButton(makeEligibility({ blockers: [soft, hard] }));
    expect(result?.reason).toBe('security-scan-blocked');
  });
});

describe('findMaturityLiftableAt', () => {
  const blocker = (reason: string, liftableAt?: unknown) => ({ reason, liftableAt });

  it('returns the earliest parseable liftableAt across both maturity blockers', () => {
    expect(
      findMaturityLiftableAt({
        updateEligibility: {
          blockers: [
            blocker('maturity-not-reached', '2026-07-15T12:00:00.000Z'),
            blocker('maturity-releases-not-reached', '2026-07-14T12:00:00.000Z'),
            blocker('maturity-not-reached', '2026-07-16T12:00:00.000Z'),
          ],
        },
      }),
    ).toBe('2026-07-14T12:00:00.000Z');
  });

  it('ignores non-maturity blockers, bad timestamps and malformed entries', () => {
    expect(
      findMaturityLiftableAt({
        updateEligibility: {
          blockers: [
            null,
            'nope',
            blocker('security-scan-blocked', '2026-07-14T12:00:00.000Z'),
            blocker('maturity-not-reached'),
            blocker('maturity-not-reached', 'not-a-date'),
          ],
        },
      }),
    ).toBeUndefined();
  });

  it('returns undefined without an eligibility payload or blockers array', () => {
    expect(findMaturityLiftableAt({})).toBeUndefined();
    expect(findMaturityLiftableAt({ updateEligibility: 'x' })).toBeUndefined();
    expect(findMaturityLiftableAt({ updateEligibility: {} })).toBeUndefined();
  });
});
