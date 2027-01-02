import { describe, expect, test, vi } from 'vitest';
import {
  isMaturityAgeGatePending,
  resolveCandidateMaturityAge,
} from '../../model/maturity-policy.js';
import { getErrorMessage } from '../../util/error.js';
import { uniqStrings } from '../../util/string-array.js';
import { createUpdatePolicyHandlers } from './update-policy.js';

function createHarness(
  containerOverrides: Record<string, unknown> = {},
  updateContainer?: (container: any) => any,
) {
  const container: any = { id: 'c1', ...containerOverrides };
  const storeContainer = {
    getContainer: vi.fn(() => container),
    updateContainer: vi.fn(updateContainer ?? ((value: any) => value)),
  };
  const recordAuditEvent = vi.fn();
  const handlers = createUpdatePolicyHandlers({
    storeContainer,
    uniqStrings: (values: string[]) => uniqStrings(values),
    getErrorMessage: (error: unknown) => getErrorMessage(error),
    redactContainerRuntimeEnv: (value: any) => value,
    recordAuditEvent,
  } as never);
  return { container, storeContainer, recordAuditEvent, handlers };
}

function createLayeredHarness(
  containerOverrides: Record<string, unknown> = {},
  updateContainer?: (container: any) => any,
) {
  return createHarness(
    {
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: {},
      },
      updatePolicyOverrides: {},
      updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'env' },
      ...containerOverrides,
    },
    updateContainer,
  );
}

function run(harness: ReturnType<typeof createHarness>, action: string, body = {}) {
  return harness.handlers.applyContainerUpdatePolicyAction(harness.container, action, body);
}

describe('update-policy mutants: client-safe error messages', () => {
  test.each([
    [{ mode: 'mature', skipReleases: 'abc' }, 'Invalid maturity skipReleases value'],
    [{ mode: 'mature', releaseFallbackDays: 'abc' }, 'Invalid maturity releaseFallbackDays value'],
    [{ mode: 'mature', minAgeDays: 'abc' }, 'Invalid maturity minAgeDays value'],
    [{ mode: 'sometimes' }, 'Invalid maturity mode; expected "all" or "mature"'],
  ])('set-maturity-policy %j reports %s on both policy shapes', (body, message) => {
    expect(run(createHarness(), 'set-maturity-policy', body)).toStrictEqual({ error: message });
    expect(run(createLayeredHarness(), 'set-maturity-policy', body)).toStrictEqual({
      error: message,
    });
  });

  test('snooze reports the exact invalid date and invalid days messages', () => {
    expect(run(createHarness(), 'snooze', { snoozeUntil: 'nope' })).toStrictEqual({
      error: 'Invalid snoozeUntil date',
    });
    expect(run(createHarness(), 'snooze', { days: 'x' })).toStrictEqual({
      error: 'Invalid snooze days value',
    });
  });

  test('an unexpected failure is reported generically', () => {
    const harness = createHarness({}, () => {
      throw new Error('disk exploded');
    });
    expect(run(harness, 'clear-skips')).toStrictEqual({
      error: 'Failed to update container policy',
    });
  });
});

describe('update-policy mutants: snooze day bounds', () => {
  test('365 days is accepted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    try {
      const harness = createHarness();
      const result = run(harness, 'snooze', { days: 365 });
      expect('container' in result).toBe(true);
      expect(harness.container.updatePolicy.snoozeUntil).toBe('2031-01-01T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([0, -1, 366])('%s days is rejected', (days) => {
    expect(run(createHarness(), 'snooze', { days })).toStrictEqual({
      error: 'Invalid snooze days value',
    });
  });
});

describe('update-policy mutants: skip-current without a usable update', () => {
  test('a container with no updateKind has nothing to skip', () => {
    expect(run(createHarness(), 'skip-current')).toStrictEqual({
      error: 'No current update available to skip',
    });
    expect(run(createLayeredHarness(), 'skip-current')).toStrictEqual({
      error: 'No current update available to skip',
    });
  });

  test('a digest update with neither remote value nor result has no value to skip', () => {
    const body = { updateKind: { kind: 'digest' } };
    expect(run(createHarness(body), 'skip-current')).toStrictEqual({
      error: 'No update value available to skip',
    });
    expect(run(createLayeredHarness(body), 'skip-current')).toStrictEqual({
      error: 'No update value available to skip',
    });
  });

  test('a tag update with neither remote value nor result has no value to skip', () => {
    const body = { updateKind: { kind: 'tag' } };
    expect(run(createHarness(body), 'skip-current')).toStrictEqual({
      error: 'No update value available to skip',
    });
  });

  test('a digest update falls back to the result digest', () => {
    const harness = createHarness({
      updateKind: { kind: 'digest' },
      result: { digest: 'sha256:fromresult' },
    });
    run(harness, 'skip-current');
    expect(harness.container.updatePolicy).toStrictEqual({ skipDigests: ['sha256:fromresult'] });
  });
});

describe('update-policy mutants: remove-skip value trimming', () => {
  test('a padded value removes the matching tag on a flat policy', () => {
    const harness = createHarness({ updatePolicy: { skipTags: ['1.0.0', '2.0.0'] } });
    run(harness, 'remove-skip', { kind: 'tag', value: '  1.0.0  ' });
    expect(harness.container.updatePolicy).toStrictEqual({ skipTags: ['2.0.0'] });
  });

  test('a padded value removes the matching digest on a flat policy', () => {
    const harness = createHarness({ updatePolicy: { skipDigests: ['sha256:a', 'sha256:b'] } });
    run(harness, 'remove-skip', { kind: 'digest', value: ' sha256:a ' });
    expect(harness.container.updatePolicy).toStrictEqual({ skipDigests: ['sha256:b'] });
  });

  test('a padded value removes the matching tag on a layered policy', () => {
    const harness = createLayeredHarness({
      updatePolicyOverrides: { skipTags: ['1.0.0', '2.0.0'] },
    });
    run(harness, 'remove-skip', { kind: 'tag', value: ' 1.0.0 ' });
    expect(harness.container.updatePolicyOverrides.skipTags).toStrictEqual(['2.0.0']);
  });

  test('removing the last entry drops the field from a flat policy', () => {
    const harness = createHarness({
      updatePolicy: { skipTags: ['1.0.0'], skipDigests: ['sha256:a'] },
    });
    run(harness, 'remove-skip', { kind: 'tag', value: '1.0.0' });
    expect(harness.container.updatePolicy).toStrictEqual({ skipDigests: ['sha256:a'] });
    run(harness, 'remove-skip', { kind: 'digest', value: 'sha256:a' });
    expect(harness.container.updatePolicy).toBeUndefined();
  });
});

describe('update-policy mutants: empty arrays and flat policies', () => {
  test('empty skip arrays on a flat policy are dropped when other actions run', () => {
    const harness = createHarness({
      updatePolicy: { skipTags: [], skipDigests: [], maturityMode: 'mature' },
    });
    run(harness, 'unsnooze');
    expect(harness.container.updatePolicy).toStrictEqual({ maturityMode: 'mature' });
  });

  test('a flat policy never gains layered fields', () => {
    const harness = createHarness({ updatePolicy: { maturityMode: 'mature' } });
    run(harness, 'unsnooze');
    expect('updatePolicyDeclarative' in harness.container).toBe(false);
    expect('updatePolicyOverrides' in harness.container).toBe(false);
    expect('updatePolicySources' in harness.container).toBe(false);
    expect(harness.recordAuditEvent).not.toHaveBeenCalled();
  });

  test('an empty flat policy result is stored as undefined', () => {
    const harness = createHarness({ updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' } });
    run(harness, 'unsnooze');
    expect(harness.container.updatePolicy).toBeUndefined();
  });
});

describe('update-policy mutants: layered authoritative empties', () => {
  test('an authoritative empty override array survives an unrelated action', () => {
    const harness = createLayeredHarness({
      updatePolicyDeclarative: { env: {}, label: { skipTags: ['from-label'] } },
      updatePolicyOverrides: { skipTags: [] },
      updatePolicy: undefined,
      updatePolicySources: {},
    });
    run(harness, 'snooze', { snoozeUntil: '2099-01-01T00:00:00.000Z' });
    expect(harness.container.updatePolicyOverrides).toStrictEqual({
      skipTags: [],
      snoozeUntil: '2099-01-01T00:00:00.000Z',
    });
    expect(harness.container.updatePolicy.skipTags).toStrictEqual([]);
  });
});

describe('update-policy mutants: maturity min age fallback', () => {
  test('layered: an omitted minAgeDays keeps the major label in force', () => {
    const harness = createLayeredHarness({
      labels: { 'dd.updatePolicy.maturityMinAgeDaysMajor': '30' },
      updateKind: {
        kind: 'tag',
        localValue: '1.2.3',
        remoteValue: '2.0.0',
        semverDiff: 'major',
      },
      updateDetectedAt: '2026-06-01T00:00:00.000Z',
    });
    run(harness, 'set-maturity-policy', { mode: 'mature', skipReleases: 1 });
    expect(harness.container.updatePolicyOverrides).toEqual({
      maturityMode: 'mature',
      maturitySkipReleases: 1,
    });
    expect(resolveCandidateMaturityAge(harness.container)).toEqual({
      minAgeDays: 30,
      source: 'label',
    });
    expect(isMaturityAgeGatePending(harness.container, Date.parse('2026-06-09'))).toBe(true);
  });

  test('layered: an omitted minAgeDays with no effective value uses the default', () => {
    const harness = createLayeredHarness({
      updatePolicy: undefined,
      updatePolicyDeclarative: { env: {}, label: {} },
      updatePolicySources: {},
    });
    run(harness, 'set-maturity-policy', { mode: 'mature' });
    expect(harness.container.updatePolicyOverrides).toEqual({ maturityMode: 'mature' });
    expect(resolveCandidateMaturityAge(harness.container).minAgeDays).toBe(7);
  });

  test('layered: an explicit minimum stays in force after a mode-only edit', () => {
    const harness = createLayeredHarness({
      labels: { 'dd.updatePolicy.maturityMinAgeDaysMajor': '30' },
      updateKind: {
        kind: 'tag',
        localValue: '1.2.3',
        remoteValue: '2.0.0',
        semverDiff: 'major',
      },
    });
    run(harness, 'set-maturity-policy', { mode: 'mature', minAgeDays: 14 });
    run(harness, 'set-maturity-policy', { mode: 'mature' });
    expect(harness.container.updatePolicyOverrides.maturityMinAgeDays).toBe(14);
    expect(resolveCandidateMaturityAge(harness.container)).toEqual({
      minAgeDays: 14,
      source: 'override',
    });
  });

  test('flat: an omitted minAgeDays keeps the stored value', () => {
    const harness = createHarness({
      updatePolicy: { maturityMode: 'all', maturityMinAgeDays: 14 },
    });
    run(harness, 'set-maturity-policy', { mode: 'mature' });
    expect(harness.container.updatePolicy).toStrictEqual({
      maturityMode: 'mature',
      maturityMinAgeDays: 14,
    });
  });

  test('flat: an omitted minAgeDays with nothing stored uses the default', () => {
    const harness = createHarness();
    run(harness, 'set-maturity-policy', { mode: 'mature' });
    expect(harness.container.updatePolicy).toStrictEqual({
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
    });
  });
});

describe('update-policy mutants: override audit', () => {
  test('changing the value of a field present before and after is audited as a set', () => {
    const harness = createLayeredHarness({
      updatePolicy: { skipTags: ['a'] },
      updatePolicyDeclarative: { env: {}, label: {} },
      updatePolicyOverrides: { skipTags: ['a'] },
      updatePolicySources: { skipTags: 'override' },
      updateKind: { kind: 'tag', remoteValue: 'b' },
    });
    run(harness, 'skip-current');
    expect(harness.recordAuditEvent).toHaveBeenCalledOnce();
    const event = harness.recordAuditEvent.mock.calls[0][0];
    expect(event.action).toBe('update-policy-override-set');
    expect(event.status).toBe('success');
    const details = JSON.parse(event.details);
    expect(details.operation).toBe('skip-current');
    expect(Object.keys(details.fields)).toStrictEqual(['skipTags']);
    expect(details.fields.skipTags.override).toStrictEqual(['a', 'b']);
  });

  test('re-applying identical values records nothing', () => {
    const harness = createLayeredHarness({
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      updatePolicyOverrides: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      updatePolicySources: { maturityMode: 'override', maturityMinAgeDays: 'override' },
    });
    run(harness, 'set-maturity-policy', { mode: 'mature', minAgeDays: 7 });
    expect(harness.recordAuditEvent).not.toHaveBeenCalled();
  });

  test('a field set before and absent after is audited as cleared', () => {
    const harness = createLayeredHarness({
      updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' },
      updatePolicyDeclarative: { env: {}, label: {} },
      updatePolicyOverrides: { snoozeUntil: '2099-01-01T00:00:00.000Z' },
      updatePolicySources: {},
    });
    run(harness, 'unsnooze');
    expect(harness.recordAuditEvent).toHaveBeenCalledOnce();
    expect(harness.recordAuditEvent.mock.calls[0][0].action).toBe('update-policy-override-cleared');
  });

  test('records each declarative layer for a skip field and nulls them for snoozeUntil', () => {
    const snooze = '2099-01-01T00:00:00.000Z';
    const harness = createLayeredHarness({
      updatePolicy: undefined,
      updatePolicyDeclarative: {
        env: { skipTags: ['e'], snoozeUntil: snooze },
        label: { skipTags: ['l'], snoozeUntil: snooze },
      },
      groupPolicy: { updatePolicy: { skipTags: ['g'], snoozeUntil: snooze } },
      updatePolicyOverrides: {},
      updatePolicySources: {},
      updateKind: { kind: 'tag', remoteValue: 'o' },
    });
    run(harness, 'skip-current');
    const skipDetails = JSON.parse(harness.recordAuditEvent.mock.calls[0][0].details);
    expect(skipDetails.fields.skipTags.env).toStrictEqual(['e']);
    expect(skipDetails.fields.skipTags.label).toStrictEqual(['l']);
    expect(skipDetails.fields.skipTags.group).toStrictEqual(['g']);
    expect(skipDetails.fields.skipTags.override).toStrictEqual(['o']);

    harness.recordAuditEvent.mockClear();
    run(harness, 'snooze', { snoozeUntil: '2100-01-01T00:00:00.000Z' });
    const snoozeCall = harness.recordAuditEvent.mock.calls
      .map((call) => JSON.parse(call[0].details))
      .find((details) => 'snoozeUntil' in details.fields);
    expect(snoozeCall.fields.snoozeUntil.env).toBeNull();
    expect(snoozeCall.fields.snoozeUntil.label).toBeNull();
    expect(snoozeCall.fields.snoozeUntil.group).toBeNull();
    expect(snoozeCall.fields.snoozeUntil.override).toBe('2100-01-01T00:00:00.000Z');
  });

  test('audits against a stored container that carries no declarative layers', () => {
    const harness = createLayeredHarness(
      {
        updatePolicy: undefined,
        updatePolicyDeclarative: { env: {}, label: {} },
        updatePolicyOverrides: {},
        updatePolicySources: {},
        updateKind: { kind: 'tag', remoteValue: 'x' },
      },
      () => ({ id: 'c1' }),
    );
    const result = run(harness, 'skip-current');
    expect(result).toStrictEqual({ container: { id: 'c1' } });
    expect(harness.recordAuditEvent).toHaveBeenCalledOnce();
    const details = JSON.parse(harness.recordAuditEvent.mock.calls[0][0].details);
    expect(details.fields.skipTags).toStrictEqual({
      env: null,
      group: null,
      label: null,
      override: ['x'],
      effective: null,
      source: null,
    });
  });
});

describe('update-policy mutants: flat remove-skip validation', () => {
  test.each([
    [{ kind: 'nope', value: 'x' }, 'Invalid remove-skip kind; expected "tag" or "digest"'],
    [{ value: 'x' }, 'Invalid remove-skip kind; expected "tag" or "digest"'],
    [{ kind: 'tag', value: 42 }, 'Invalid remove-skip value; expected a non-empty string'],
    [{ kind: 'tag' }, 'Invalid remove-skip value; expected a non-empty string'],
    [{ kind: 'digest', value: '   ' }, 'Invalid remove-skip value; expected a non-empty string'],
  ])('flat policy rejects %j', (body, error) => {
    const harness = createHarness({ updatePolicy: { skipTags: ['1.0.0'] } });
    expect(run(harness, 'remove-skip', body)).toStrictEqual({ error });
    expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
  });

  test('layered policy rejects the same malformed bodies', () => {
    expect(run(createLayeredHarness(), 'remove-skip', { kind: 'tag', value: 42 })).toStrictEqual({
      error: 'Invalid remove-skip value; expected a non-empty string',
    });
    expect(run(createLayeredHarness(), 'remove-skip', { kind: 'x', value: 'a' })).toStrictEqual({
      error: 'Invalid remove-skip kind; expected "tag" or "digest"',
    });
  });

  test('removing from a policy that has no skip lists is a clean no-op', () => {
    const harness = createHarness({ updatePolicy: { maturityMode: 'mature' } });
    const result = run(harness, 'remove-skip', { kind: 'tag', value: 'a' });
    expect('container' in result).toBe(true);
    expect(harness.container.updatePolicy).toStrictEqual({ maturityMode: 'mature' });
    run(harness, 'remove-skip', { kind: 'digest', value: 'sha256:a' });
    expect(harness.container.updatePolicy).toStrictEqual({ maturityMode: 'mature' });
  });

  test.each([
    ['null', null],
    ['zero', 0],
  ])('a stored %s snoozeUntil is dropped, not read as the epoch', (_label, snoozeUntil) => {
    const harness = createHarness({ updatePolicy: { skipTags: ['1.0.0'], snoozeUntil } });
    const result = run(harness, 'remove-skip', { kind: 'tag', value: '1.0.0' });
    expect('container' in result).toBe(true);
    expect(harness.container.updatePolicy).toBeUndefined();
  });

  test('removing a tag that is not listed keeps the others', () => {
    const harness = createHarness({ updatePolicy: { skipTags: ['1.0.0'] } });
    run(harness, 'remove-skip', { kind: 'tag', value: '9.9.9' });
    expect(harness.container.updatePolicy).toStrictEqual({ skipTags: ['1.0.0'] });
  });
});
