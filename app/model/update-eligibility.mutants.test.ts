import type { Container } from './container.js';
import {
  computeUpdateEligibility,
  getHardBlockers,
  getSoftBlockers,
  type UpdateBlocker,
  type UpdateEligibilityContext,
} from './update-eligibility.js';

const NOW = new Date('2026-04-23T12:00:00.000Z').getTime();
const DAY_MS = 86_400_000;
const GROUP_HINT = 'Change the group policy, or move the container with dd.group.';

const BASE_IMAGE = {
  id: 'img-1',
  registry: { name: 'hub', url: 'https://registry-1.docker.io' },
  name: 'nginx',
  tag: { value: '1.0.0', semver: true },
  digest: { watch: false },
  architecture: 'amd64',
  os: 'linux',
};

function makeContainer(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    displayName: 'web',
    displayIcon: 'mdi:docker',
    status: 'running',
    watcher: 'local',
    image: BASE_IMAGE,
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
    ...overrides,
  } as unknown as Container;
}

function makeTagUpdate(overrides: Record<string, unknown> = {}): Container {
  return makeContainer({
    result: { tag: '1.1.0' },
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    ...overrides,
  });
}

function makeDigestUpdate(overrides: Record<string, unknown> = {}): Container {
  return makeContainer({
    image: { ...BASE_IMAGE, digest: { watch: true, value: 'sha256:aaa' } },
    result: { digest: 'sha256:bbb' },
    updateAvailable: true,
    updateKind: {
      kind: 'digest',
      localValue: 'sha256:aaa',
      remoteValue: 'sha256:bbb',
      semverDiff: 'unknown',
    },
    ...overrides,
  });
}

function makeTrigger(overrides: Record<string, unknown> = {}) {
  return {
    type: 'docker',
    agent: undefined,
    configuration: { threshold: 'all' },
    getId: () => 'docker.update',
    ...overrides,
  };
}

function ctx(overrides: Partial<UpdateEligibilityContext> = {}): UpdateEligibilityContext {
  return {
    triggers: { 'docker.update': makeTrigger() as never },
    getActiveOperation: () => undefined,
    now: NOW,
    ...overrides,
  };
}

function evaluate(container: Container, context: Partial<UpdateEligibilityContext> = {}) {
  return computeUpdateEligibility(container, ctx(context));
}

function blockerFor(reason: UpdateBlocker['reason'], container: Container, context = {}) {
  return evaluate(container, context).blockers.find((blocker) => blocker.reason === reason);
}

function reasons(container: Container, context = {}) {
  return evaluate(container, context).blockers.map((blocker) => blocker.reason);
}

describe('computeUpdateEligibility mutation pins', () => {
  let originalTz: string | undefined;

  beforeAll(() => {
    originalTz = process.env.TZ;
    process.env.TZ = 'UTC';
  });

  afterAll(() => {
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
  });

  describe('when a raw update exists', () => {
    const noUpdate = (container: Container) =>
      reasons(container).length === 1 && reasons(container)[0] === 'no-update-available';

    test('the no-update blocker is hard, not actionable and says so', () => {
      expect(evaluate(makeContainer({ result: { tag: '1.0.0' } })).blockers).toStrictEqual([
        {
          reason: 'no-update-available',
          severity: 'hard',
          message: 'No newer image detected.',
          actionable: false,
        },
      ]);
    });

    test('a changed tag is an update only when both sides report a tag', () => {
      expect(noUpdate(makeContainer({ result: { tag: '1.1.0' } }))).toBe(false);
      expect(
        noUpdate(
          makeContainer({
            image: { ...BASE_IMAGE, tag: { semver: true } },
            result: { tag: '1.1.0' },
          }),
        ),
      ).toBe(true);
      expect(noUpdate(makeContainer({ result: {} }))).toBe(true);
      expect(
        noUpdate(makeContainer({ image: { ...BASE_IMAGE, tag: { semver: true } }, result: {} })),
      ).toBe(true);
      expect(noUpdate(makeContainer({ result: { tag: '1.0.0' } }))).toBe(true);
    });

    test('an image that reports no tag or digest object at all has no raw update', () => {
      const { tag: _tag, digest: _digest, ...bareImage } = BASE_IMAGE;

      expect(noUpdate(makeContainer({ image: bareImage, result: { tag: '1.1.0' } }))).toBe(true);
      expect(noUpdate(makeContainer({ image: bareImage, result: { digest: 'sha256:bbb' } }))).toBe(
        true,
      );
    });

    test('created dates count only when both sides report one and they differ', () => {
      const created = '2026-01-01T00:00:00.000Z';
      const later = '2026-02-01T00:00:00.000Z';
      const image = { ...BASE_IMAGE, created };

      expect(noUpdate(makeContainer({ image, result: { tag: '1.0.0', created: later } }))).toBe(
        false,
      );
      expect(noUpdate(makeContainer({ image, result: { tag: '1.0.0', created } }))).toBe(true);
      expect(noUpdate(makeContainer({ image, result: { tag: '1.0.0' } }))).toBe(true);
      expect(noUpdate(makeContainer({ result: { tag: '1.0.0', created: later } }))).toBe(true);
      expect(noUpdate(makeContainer({ result: { tag: '1.0.0' } }))).toBe(true);
    });

    test('a digest counts only when watched, known on both sides and different', () => {
      const withDigest = (digest: Record<string, unknown>, resultDigest?: string) =>
        makeContainer({
          image: { ...BASE_IMAGE, digest },
          result: { tag: '1.0.0', ...(resultDigest ? { digest: resultDigest } : {}) },
        });

      expect(noUpdate(withDigest({ watch: true, value: 'sha256:aaa' }, 'sha256:bbb'))).toBe(false);
      expect(noUpdate(withDigest({ watch: false, value: 'sha256:aaa' }, 'sha256:bbb'))).toBe(true);
      expect(noUpdate(withDigest({ watch: true }, 'sha256:bbb'))).toBe(true);
      expect(noUpdate(withDigest({ watch: true, value: 'sha256:aaa' }))).toBe(true);
      expect(noUpdate(withDigest({ watch: true, value: 'sha256:aaa' }, 'sha256:aaa'))).toBe(true);
    });
  });

  describe('hard blocker messages', () => {
    const only = (container: Container, context = {}) => evaluate(container, context).blockers;

    test('a blocked current scan is a hard blocker with the severity hint', () => {
      const container = makeTagUpdate({ security: { scan: { status: 'blocked' } } });

      expect(only(container)).toStrictEqual([
        {
          reason: 'security-scan-blocked',
          severity: 'hard',
          message: 'Security scan is blocking this update (critical/high vulnerabilities).',
          actionable: true,
          actionHint: 'Lower the scan severity threshold before updating.',
        },
      ]);
    });

    test('a blocked update scan alone is a hard blocker', () => {
      const container = makeTagUpdate({ security: { updateScan: { status: 'blocked' } } });

      expect(reasons(container)).toStrictEqual(['security-scan-blocked']);
    });

    test('a passed current scan does not block', () => {
      const container = makeTagUpdate({ security: { scan: { status: 'passed' } } });

      expect(reasons(container)).toStrictEqual([]);
    });

    test('a rolled-back target is a hard blocker that carries the rollback record', () => {
      const container = makeTagUpdate({
        updateRollback: {
          recordedAt: '2026-04-22T00:00:00.000Z',
          targetDigest: '1.1.0',
          reason: 'health-check',
          lastError: 'boom',
        },
      });

      expect(only(container)).toStrictEqual([
        {
          reason: 'last-update-rolled-back',
          severity: 'hard',
          message:
            'Last update attempt rolled back. The same target image is blocked until a newer image is available.',
          actionable: true,
          actionHint:
            'Wait for a newer image to be released, or set dd.update.rollback-gate=off to override.',
          details: {
            targetDigest: '1.1.0',
            rollbackReason: 'health-check',
            lastError: 'boom',
            recordedAt: '2026-04-22T00:00:00.000Z',
          },
        },
      ]);
    });

    test('a rollback of a different target does not block', () => {
      const container = makeTagUpdate({
        updateRollback: {
          recordedAt: '2026-04-22T00:00:00.000Z',
          targetDigest: '1.0.9',
          reason: 'health-check',
        },
      });

      expect(reasons(container)).toStrictEqual([]);
    });

    test('the self container without a usable socket is a hard blocker with the fix', () => {
      const container = makeTagUpdate({
        image: { ...BASE_IMAGE, name: 'ghcr.io/codeswhat/drydock' },
      });

      expect(only(container, { isSelfUpdateAvailable: false })).toStrictEqual([
        {
          reason: 'self-update-unavailable',
          severity: 'hard',
          message:
            'Self-update cannot run in this deployment: the Docker socket is not bind-mounted and the watcher is not configured with a TCP Docker host.',
          actionable: true,
          actionHint:
            'Bind-mount /var/run/docker.sock into the Drydock container, or point the watcher at a TCP Docker host.',
        },
      ]);
    });

    test('a rollback container is a hard, non-actionable blocker', () => {
      const container = makeTagUpdate({ name: 'web-old-1700000000000' });

      expect(only(container)).toStrictEqual([
        {
          reason: 'rollback-container',
          severity: 'hard',
          message: 'This is a rollback container created during a previous update.',
          actionable: false,
        },
      ]);
    });

    test('a running operation reports its id and status', () => {
      const container = makeTagUpdate();

      expect(
        only(container, { getActiveOperation: () => ({ id: 'op-1', status: 'in-progress' }) }),
      ).toStrictEqual([
        {
          reason: 'active-operation',
          severity: 'hard',
          message: 'Update already in progress.',
          actionable: false,
          details: { operationId: 'op-1', status: 'in-progress' },
        },
      ]);
      expect(
        only(container, { getActiveOperation: () => ({ id: 'op-2', status: 'queued' }) })[0]
          .message,
      ).toBe('Update already queued.');
    });
  });

  describe('blocker severity helpers', () => {
    test('hard and soft blockers are split by severity', () => {
      const eligibility = evaluate(
        makeTagUpdate({ updatePolicy: { skipTags: ['1.1.0'] }, name: 'web-old-1700000000000' }),
      );

      expect(getHardBlockers(eligibility).map((b) => b.reason)).toStrictEqual([
        'rollback-container',
      ]);
      expect(getSoftBlockers(eligibility).map((b) => b.reason)).toStrictEqual(['skip-tag']);
    });
  });

  describe('update mode reflection', () => {
    test('a global mode carries no group key at all', () => {
      expect(evaluate(makeTagUpdate(), { updateMode: 'auto' }).updateMode).toStrictEqual({
        value: 'auto',
        source: 'global',
      });
    });

    test('a stricter group mode names its group', () => {
      const groupPolicy = {
        id: 'policy-1',
        group: 'payments',
        revision: 1,
        updatePolicy: {},
        actions: { updateMode: 'manual' },
      };

      expect(
        evaluate(makeTagUpdate({ groupPolicy }), { updateMode: 'auto' }).updateMode,
      ).toStrictEqual({ value: 'manual', source: 'group', group: 'payments' });
    });
  });

  describe('rollback gate', () => {
    const rolledBack = (labels?: Record<string, string>) =>
      makeTagUpdate({
        labels,
        updateRollback: {
          recordedAt: '2026-04-22T00:00:00.000Z',
          targetDigest: '1.1.0',
          reason: 'health-check',
          lastError: 'boom',
        },
      });

    test('the same target stays blocked unless the gate label says off', () => {
      expect(reasons(rolledBack())).toStrictEqual(['last-update-rolled-back']);
      expect(reasons(rolledBack({ 'dd.update.rollback-gate': 'on' }))).toStrictEqual([
        'last-update-rolled-back',
      ]);
    });

    test.each(['off', 'OFF', ' Off '])('the gate label %j lifts the block', (label) => {
      expect(reasons(rolledBack({ 'dd.update.rollback-gate': label }))).toStrictEqual([]);
    });
  });

  describe('snooze', () => {
    test('reports the exact soft blocker with a readable date', () => {
      const snoozeUntil = '2030-06-15T12:00:00.000Z';

      expect(evaluate(makeTagUpdate({ updatePolicy: { snoozeUntil } })).blockers).toStrictEqual([
        {
          reason: 'snoozed',
          severity: 'soft',
          message: 'Snoozed until Jun 15, 2030.',
          actionable: true,
          actionHint: 'Clear snooze from the container menu.',
          liftableAt: snoozeUntil,
        },
      ]);
    });

    test('a snooze that ends exactly now no longer holds the update', () => {
      const snoozeUntil = new Date(NOW).toISOString();

      expect(reasons(makeTagUpdate({ updatePolicy: { snoozeUntil } }))).toStrictEqual([]);
    });
  });

  describe('skip lists', () => {
    test('a skipped tag is a soft blocker that names the tag', () => {
      expect(
        evaluate(makeTagUpdate({ updatePolicy: { skipTags: ['1.1.0'] } })).blockers,
      ).toStrictEqual([
        {
          reason: 'skip-tag',
          severity: 'soft',
          message: 'Tag 1.1.0 is in the skip list.',
          actionable: true,
          actionHint: 'Remove the skip entry from the container menu.',
          details: { skippedTag: '1.1.0' },
        },
      ]);
    });

    test('a skipped digest is a soft blocker that names the digest', () => {
      expect(
        evaluate(makeDigestUpdate({ updatePolicy: { skipDigests: ['sha256:bbb'] } })).blockers,
      ).toStrictEqual([
        {
          reason: 'skip-digest',
          severity: 'soft',
          message: 'Digest sha256:bbb is in the skip list.',
          actionable: true,
          actionHint: 'Remove the skip entry from the container menu.',
          details: { skippedDigest: 'sha256:bbb' },
        },
      ]);
    });
  });

  describe('maturity age gate', () => {
    const matureAt = (ageDays: number, extra: Record<string, unknown> = {}) =>
      makeTagUpdate({
        updateDetectedAt: new Date(NOW - ageDays * DAY_MS).toISOString(),
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        ...extra,
      });

    test('reports the age gate with the clock it measured and when it lifts', () => {
      const container = matureAt(2, { updatePolicySources: { maturityMinAgeDays: 'label' } });

      expect(evaluate(container).blockers).toStrictEqual([
        {
          reason: 'maturity-not-reached',
          severity: 'soft',
          message: 'Maturity policy requires updates to be at least 7 days old (from label).',
          actionable: true,
          actionHint: "Change maturity mode to 'all' or wait for the gate to clear.",
          liftableAt: new Date(NOW + 5 * DAY_MS).toISOString(),
          details: {
            minAgeDays: 7,
            policySource: 'label',
            remainingMs: 5 * DAY_MS,
            clockSource: 'detectedAt',
            clockStartAt: new Date(NOW - 2 * DAY_MS).toISOString(),
          },
        },
      ]);
    });

    test('the age-days source wins over the mode source when both exist', () => {
      const container = matureAt(2, {
        updatePolicySources: { maturityMinAgeDays: 'label', maturityMode: 'env' },
      });

      expect(blockerFor('maturity-not-reached', container)?.details?.policySource).toBe('label');
    });

    test('the mode source is named when it is the only one', () => {
      const container = matureAt(2, { updatePolicySources: { maturityMode: 'env' } });
      const blocker = blockerFor('maturity-not-reached', container);

      expect(blocker?.message).toBe(
        'Maturity policy requires updates to be at least 7 days old (from env).',
      );
      expect(blocker?.details?.policySource).toBe('env');
    });

    test('without any source the message and details name none', () => {
      const blocker = blockerFor('maturity-not-reached', matureAt(2));

      expect(blocker?.message).toBe('Maturity policy requires updates to be at least 7 days old.');
      expect(blocker?.details).not.toHaveProperty('policySource');
    });

    test('with no clock at all the full minimum age remains and nothing is liftable', () => {
      const container = makeTagUpdate({
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      });

      expect(evaluate(container).blockers).toStrictEqual([
        {
          reason: 'maturity-not-reached',
          severity: 'soft',
          message: 'Maturity policy requires updates to be at least 7 days old.',
          actionable: true,
          actionHint: "Change maturity mode to 'all' or wait for the gate to clear.",
          details: { minAgeDays: 7, remainingMs: 7 * DAY_MS },
        },
      ]);
    });

    test('an update exactly as old as the minimum is mature', () => {
      expect(reasons(matureAt(7))).toStrictEqual([]);
      expect(reasons(matureAt(7 - 1 / 86_400))).toStrictEqual(['maturity-not-reached']);
    });
  });

  describe('release count maturity gate', () => {
    const familyHold = (extraPolicy: Record<string, unknown> = {}) =>
      makeTagUpdate({
        updateDetectedAt: new Date(NOW - 20 * DAY_MS).toISOString(),
        updatePolicy: {
          maturityMode: 'mature',
          maturityMinAgeDays: 5,
          maturitySkipReleases: 2,
          ...extraPolicy,
        },
        updatePolicySources: { maturitySkipReleases: 'group' },
        result: {
          tag: '2.0.8',
          releaseMaturity: { version: '2.0.8', family: '2', earlierReleases: 1 },
        },
      });

    test('family evidence is reported in full with its own message and hint', () => {
      expect(evaluate(familyHold({ maturityReleaseFallbackDays: 0 })).blockers).toStrictEqual([
        {
          reason: 'maturity-releases-not-reached',
          severity: 'soft',
          message:
            'Maturity policy requires 2 earlier stable releases in family 2; 1 are available.',
          actionable: true,
          actionHint:
            "Wait for releases, configure an age fallback or change maturity mode to 'all'.",
          details: {
            requiredReleases: 2,
            evidenceAvailable: true,
            source: 'family',
            version: '2.0.8',
            family: '2',
            earlierReleases: 1,
            policySource: 'group',
          },
        },
      ]);
    });

    test('a fallback day count appears in the details only when it is above zero', () => {
      expect(blockerFor('maturity-releases-not-reached', familyHold())?.details).not.toHaveProperty(
        'fallbackDays',
      );
      expect(
        blockerFor('maturity-releases-not-reached', familyHold({ maturityReleaseFallbackDays: 0 }))
          ?.details,
      ).not.toHaveProperty('fallbackDays');
      expect(
        blockerFor('maturity-releases-not-reached', familyHold({ maturityReleaseFallbackDays: 30 }))
          ?.details,
      ).toHaveProperty('fallbackDays', 30);
    });

    test('with no evidence at all the message says it is unavailable', () => {
      const container = makeTagUpdate({
        updateDetectedAt: new Date(NOW - 20 * DAY_MS).toISOString(),
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5, maturitySkipReleases: 2 },
      });

      expect(blockerFor('maturity-releases-not-reached', container)?.message).toBe(
        'Release maturity evidence is unavailable for this candidate. Automatic updates are held.',
      );
    });
  });

  describe('trigger level blockers', () => {
    test('no action trigger at all reports the configuration hint', () => {
      expect(evaluate(makeTagUpdate(), { triggers: undefined }).blockers).toStrictEqual([
        {
          reason: 'no-update-trigger-configured',
          severity: 'hard',
          message:
            'No docker, dockercompose, or portainer action trigger is configured for this container.',
          actionable: true,
          actionHint:
            'Configure `DD_ACTION_DOCKER_*`, `DD_ACTION_DOCKERCOMPOSE_*`, or `DD_ACTION_PORTAINER_*`.',
        },
      ]);
    });

    test('a trigger without a type is not an action trigger', () => {
      const typeless = { getId: () => 'x.y', configuration: {} };

      expect(reasons(makeTagUpdate(), { triggers: { 'x.y': typeless as never } })).toStrictEqual([
        'no-update-trigger-configured',
      ]);
    });

    test('a trigger on another agent is reported with both agents and the hint', () => {
      const container = makeTagUpdate();
      const result = evaluate(container, {
        triggers: { 'docker.update': makeTrigger({ agent: 'edge' }) as never },
      });

      expect(result.blockers).toStrictEqual([
        {
          reason: 'agent-mismatch',
          severity: 'hard',
          message: "Update trigger runs on agent 'edge'; container is on agent '<none>'.",
          actionable: true,
          actionHint: 'Configure an update trigger for the target agent.',
          details: { triggerAgent: 'edge', containerAgent: undefined, triggerId: 'docker.update' },
        },
      ]);
    });

    test('an unset threshold means all, even for an update of unknown kind', () => {
      const triggers = {
        'docker.update': makeTrigger({ configuration: {} }) as never,
      };

      expect(
        reasons(makeTagUpdate({ updateKind: { kind: 'unknown' } }), { triggers }),
      ).toStrictEqual([]);
    });

    test('an unmet threshold reports the diff and the hint', () => {
      const triggers = {
        'docker.update': makeTrigger({ configuration: { threshold: 'major-only' } }) as never,
      };

      expect(evaluate(makeTagUpdate(), { triggers }).blockers).toStrictEqual([
        {
          reason: 'threshold-not-reached',
          severity: 'soft',
          message: "Trigger threshold is 'major-only'; detected update is 'minor'.",
          actionable: true,
          actionHint: "Lower the trigger threshold (e.g. from 'major' to 'all').",
          details: {
            threshold: 'major-only',
            updateKind: 'tag',
            semverDiff: 'minor',
            triggerId: 'docker.update',
          },
        },
      ]);
    });

    test('a digest-only update fails a no-digest threshold and is reported as its kind', () => {
      const container = makeDigestUpdate({
        updateKind: { kind: 'digest', localValue: 'a', remoteValue: 'b' },
      });
      const triggers = {
        'docker.update': makeTrigger({ configuration: { threshold: 'minor-no-digest' } }) as never,
      };

      expect(blockerFor('threshold-not-reached', container, { triggers })?.message).toBe(
        "Trigger threshold is 'minor-no-digest'; detected update is 'digest'.",
      );
    });

    test('a threshold report survives an update without a kind', () => {
      const triggers = {
        'docker.update': makeTrigger({ configuration: { threshold: 'digest' } }) as never,
      };
      const blocker = blockerFor(
        'threshold-not-reached',
        makeTagUpdate({ updateKind: undefined }),
        {
          triggers,
        },
      );

      expect(blocker?.message).toBe("Trigger threshold is 'digest'; detected update is 'unknown'.");
      expect(blocker?.details).toStrictEqual({
        threshold: 'digest',
        updateKind: undefined,
        semverDiff: undefined,
        triggerId: 'docker.update',
      });
    });

    test('the threshold trigger id is left out when the trigger has no getId', () => {
      // The first trigger (no getId) backs the threshold check; the more specific
      // catch-all compose trigger wins the action-policy walk, so getId is never needed on it.
      const triggers = {
        'docker.bare': {
          type: 'docker',
          agent: undefined,
          configuration: { threshold: 'major-only' },
        } as never,
        'dockercompose.catchall': makeTrigger({
          type: 'dockercompose',
          configuration: { threshold: 'all' },
          getId: () => 'dockercompose.catchall',
        }) as never,
      };

      const blocker = blockerFor('threshold-not-reached', makeTagUpdate(), { triggers });

      expect(blocker?.details).toStrictEqual({
        threshold: 'major-only',
        updateKind: 'tag',
        semverDiff: 'minor',
        triggerId: undefined,
      });
    });
  });

  describe('trigger exclusion and inclusion', () => {
    test('a label exclusion is a hard blocker with the label origin and hint', () => {
      const container = makeTagUpdate({ actionTriggerExclude: 'docker.update' });
      const result = evaluate(container);

      expect(result.blockers).toStrictEqual([
        {
          reason: 'trigger-excluded',
          severity: 'hard',
          message: "Trigger excluded by container label dd.action.exclude='docker.update'.",
          actionable: true,
          actionHint:
            'Adjust the `dd.action.include` / `dd.action.exclude` labels on the container.',
          details: { triggerExclude: 'docker.update', triggerId: 'docker.update' },
        },
      ]);
      expect(result.actionPolicy).toStrictEqual({
        state: 'blocked',
        reason: 'excluded',
        triggerId: 'docker.update',
      });
    });

    test('a group exclusion lists every matching entry in order', () => {
      const container = makeTagUpdate({
        groupPolicy: {
          id: 'policy-1',
          group: 'payments',
          revision: 1,
          updatePolicy: {},
          actions: { exclude: ['docker.update', 'other.trigger', 'update'] },
        },
      });

      expect(evaluate(container).blockers).toStrictEqual([
        {
          reason: 'trigger-excluded',
          severity: 'hard',
          message: "Trigger excluded by group policy 'payments' (docker.update,update).",
          actionable: true,
          actionHint: GROUP_HINT,
          details: {
            triggerExclude: 'docker.update,update',
            triggerId: 'docker.update',
            excludedBy: 'group',
            group: 'payments',
            policyId: 'policy-1',
          },
        },
      ]);
    });

    test.each([
      ['no include label', undefined, 'Trigger not matched by container label dd.action.include.'],
      [
        'a non-matching include label',
        'other.trigger',
        "Trigger not matched by container label dd.action.include='other.trigger'.",
      ],
    ])(
      'an unauthorized trigger with %s is a hard not-included blocker',
      (_name, include, message) => {
        const container = makeTagUpdate({ actionTriggerInclude: include });
        const result = evaluate(container, {
          triggers: {
            'docker.update': makeTrigger({ configuration: { auto: 'oninclude' } }) as never,
          },
        });

        expect(result.blockers).toStrictEqual([
          {
            reason: 'trigger-not-included',
            severity: 'hard',
            message,
            actionable: true,
            actionHint:
              'Adjust the `dd.action.include` / `dd.action.exclude` labels on the container ' +
              '(or `dd.action.auto`, for a trigger configured with AUTO=onauto).',
            details: { triggerInclude: include, triggerId: 'docker.update' },
          },
        ]);
        expect(result.actionPolicy).toStrictEqual({
          state: 'blocked',
          reason: 'not-included',
          triggerId: 'docker.update',
        });
      },
    );
  });

  describe('action policy reflection', () => {
    test('an auto trigger whose threshold accepts the update reflects auto', () => {
      expect(evaluate(makeTagUpdate()).actionPolicy).toStrictEqual({
        state: 'auto',
        triggerId: 'docker.update',
      });
    });

    test('an auto trigger whose threshold rejects the update reflects manual', () => {
      const triggers = {
        'docker.update': makeTrigger({ configuration: { threshold: 'major-only' } }) as never,
      };

      expect(evaluate(makeTagUpdate(), { triggers }).actionPolicy).toStrictEqual({
        state: 'manual',
        triggerId: 'docker.update',
      });
    });

    test('a manual-only trigger reflects manual', () => {
      const triggers = {
        'docker.update': makeTrigger({ configuration: { auto: 'none' } }) as never,
      };

      expect(evaluate(makeTagUpdate(), { triggers }).actionPolicy).toStrictEqual({
        state: 'manual',
        triggerId: 'docker.update',
      });
    });
  });
});
