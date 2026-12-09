import { mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import type { Container } from '@/types/container';
import { MS_PER_DAY } from '@/utils/maturity-policy';
import { useContainerPolicy } from '@/views/containers/useContainerPolicy';

const mocks = vi.hoisted(() => ({
  updateContainerPolicy: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: mocks.toastSuccess, error: mocks.toastError }),
}));

vi.mock('@/services/container', () => ({
  updateContainerPolicy: mocks.updateContainerPolicy,
}));

const FIXED_NOW = Date.parse('2030-01-01T00:00:00.000Z');

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'container-1',
    identityKey: '::local::web',
    name: 'web',
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

const mountedWrappers: Array<{ unmount: () => void }> = [];

function createHarness(
  options: {
    containerActionsEnabled?: boolean;
    containerActionsDisabledReason?: string;
    containerMetaMap?: Record<string, unknown>;
    containerIdMap?: Record<string, string>;
    selectedContainer?: Container | null;
  } = {},
) {
  const selectedContainer = ref<Container | null>(options.selectedContainer ?? null);
  const containerMetaMap = ref<Record<string, unknown>>(options.containerMetaMap ?? {});
  const containerIdMap = ref<Record<string, string>>(options.containerIdMap ?? {});
  const skippedUpdates = ref(new Set<string>());
  const containerActionsEnabled = ref(options.containerActionsEnabled ?? true);
  const containerActionsDisabledReason = ref(options.containerActionsDisabledReason ?? 'Disabled');
  const loadContainers = vi.fn().mockResolvedValue(undefined);
  const refreshActionTabData = vi.fn().mockResolvedValue(undefined);

  let composable!: ReturnType<typeof useContainerPolicy>;
  const wrapper = mount(
    defineComponent({
      setup() {
        composable = useContainerPolicy({
          selectedContainer,
          containerMetaMap,
          containerIdMap,
          loadContainers,
          skippedUpdates,
          containerActionsEnabled,
          containerActionsDisabledReason,
          refreshActionTabData,
        });
        return {};
      },
      template: '<div />',
    }),
  );
  mountedWrappers.push(wrapper);

  return {
    composable,
    containerMetaMap,
    loadContainers,
    refreshActionTabData,
    selectedContainer,
    skippedUpdates,
  };
}

function selectedHarness(
  options: Omit<Parameters<typeof createHarness>[0], 'selectedContainer'> = {},
) {
  return createHarness({ ...options, selectedContainer: makeContainer() });
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const matureMeta = (overrides: Record<string, unknown> = {}) => ({
  updateAvailable: false,
  updateKind: { kind: 'tag' },
  updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
  ...overrides,
});

describe('useContainerPolicy mutation pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateContainerPolicy.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    vi.useRealTimers();
  });

  describe('list policy state derivation', () => {
    it('pads single-digit months and days in the snooze date input', () => {
      const harness = selectedHarness({
        containerMetaMap: {
          'container-1': {
            updatePolicy: { snoozeUntil: new Date(2099, 0, 5, 12, 0, 0).toISOString() },
          },
        },
      });
      expect(harness.composable.snoozeDateInput.value).toBe('2099-01-05');
    });

    it('counts only non-blank string skip entries after trimming', () => {
      const harness = createHarness({
        containerMetaMap: {
          web: {
            updatePolicy: { skipTags: ['a', '  ', '', 5, null], skipDigests: [' ', 'sha256:x'] },
          },
        },
      });
      const state = harness.composable.getContainerListPolicyState('web');
      expect(state.skipCount).toBe(2);
      expect(state.skipped).toBe(true);
    });

    it('does not flag skipped when only a snooze is active', () => {
      const harness = createHarness({
        containerMetaMap: { web: { updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' } } },
      });
      const state = harness.composable.getContainerListPolicyState('web');
      expect(state.snoozed).toBe(true);
      expect(state.skipped).toBe(false);
      expect(state.skipCount).toBe(0);
    });

    it('treats a snooze as active only strictly after now', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(FIXED_NOW);
      const stateFor = (snoozeUntil: string) =>
        createHarness({
          containerMetaMap: { web: { updatePolicy: { snoozeUntil, skipTags: ['x'] } } },
        }).composable.getContainerListPolicyState('web');

      expect(stateFor(new Date(FIXED_NOW + 1).toISOString()).snoozed).toBe(true);
      expect(stateFor(new Date(FIXED_NOW).toISOString()).snoozed).toBe(false);
      expect(stateFor(new Date(FIXED_NOW - 1000).toISOString()).snoozed).toBe(false);
      const expired = stateFor(new Date(FIXED_NOW - 1000).toISOString());
      expect(expired.snoozeUntil).toBeUndefined();
    });

    it('releases the maturity gate exactly when the minimum age is reached', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(FIXED_NOW);
      const stateFor = (detectedMs: number) =>
        createHarness({
          containerMetaMap: {
            web: matureMeta({ updateDetectedAt: new Date(detectedMs).toISOString() }),
          },
        }).composable.getContainerListPolicyState('web');

      expect(stateFor(FIXED_NOW - 7 * MS_PER_DAY).maturityBlocked).toBe(false);
      expect(stateFor(FIXED_NOW - 7 * MS_PER_DAY + 1).maturityBlocked).toBe(true);
    });

    it('does not gate on an update kind other than tag or digest', () => {
      const recent = new Date(Date.now() - 1000).toISOString();
      const harness = createHarness({
        containerMetaMap: {
          other: matureMeta({ updateDetectedAt: recent, updateKind: { kind: 'other' } }),
          emptyKind: matureMeta({ updateDetectedAt: recent, updateKind: {} }),
          tagged: matureMeta({ updateDetectedAt: recent }),
        },
      });
      expect(harness.composable.getContainerListPolicyState('other').maturityBlocked).toBe(false);
      expect(harness.composable.getContainerListPolicyState('emptyKind').maturityBlocked).toBe(
        false,
      );
      expect(harness.composable.getContainerListPolicyState('tagged').maturityBlocked).toBe(true);
    });

    it('does not throw or gate when the meta carries no updateKind at all', () => {
      const harness = createHarness({
        containerMetaMap: {
          web: {
            updateAvailable: false,
            updateDetectedAt: new Date(Date.now() - 1000).toISOString(),
            updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          },
        },
      });
      expect(harness.composable.getContainerListPolicyState('web').maturityBlocked).toBe(false);
    });

    it('returns the shared empty state for a policy with nothing set', () => {
      const harness = createHarness({
        containerMetaMap: { web: { updatePolicy: {} }, bare: {} },
      });
      const state = harness.composable.getContainerListPolicyState('web');
      expect(state).toBe(harness.composable.getContainerListPolicyState('bare'));
      expect(state).toStrictEqual({
        snoozed: false,
        skipped: false,
        skipCount: 0,
        maturityBlocked: false,
      });
    });

    it('recomputes the cached state when a meta entry is replaced in place', () => {
      const harness = createHarness({ containerMetaMap: { web: {} } });
      const first = harness.composable.getContainerListPolicyState('web');
      expect(harness.composable.getContainerListPolicyState('web')).toBe(first);
      expect(first.skipped).toBe(false);

      harness.containerMetaMap.value.web = { updatePolicy: { skipTags: ['latest'] } };
      const second = harness.composable.getContainerListPolicyState('web');
      expect(second.skipped).toBe(true);
      expect(second.skipCount).toBe(1);
    });

    it('shows the snooze date in the snoozed tooltip, and a plain label without one', () => {
      const until = '2099-04-14T12:00:00.000Z';
      const harness = createHarness({
        containerMetaMap: {
          active: { updatePolicy: { snoozeUntil: until } },
          none: {},
        },
      });
      expect(harness.composable.containerPolicyTooltip('active', 'snoozed')).toBe(
        `Updates snoozed until ${new Date(until).toLocaleString()}`,
      );
      expect(harness.composable.containerPolicyTooltip('none', 'snoozed')).toBe('Updates snoozed');
    });
  });

  describe('selected policy attribution', () => {
    it('finds the policy by id when the selected container has no name', () => {
      const harness = createHarness({
        selectedContainer: makeContainer({ id: 'container-1', name: '' }),
        containerMetaMap: { 'container-1': { updatePolicy: { skipTags: ['latest'] } } },
      });
      expect(harness.composable.selectedSkipTags.value).toEqual(['latest']);
    });

    it('does not flag an empty skip override as different from the default', () => {
      const harness = selectedHarness({
        containerMetaMap: {
          'container-1': { updatePolicyOverrides: { skipTags: [], skipDigests: [] } },
        },
      });
      expect(harness.composable.selectedPolicyOverrideFields.value).toEqual(
        new Set(['skipTags', 'skipDigests']),
      );
      expect(harness.composable.selectedPolicyOverriddenFields.value.size).toBe(0);
    });

    it('compares skip lists ignoring order and duplicates', () => {
      const harness = selectedHarness({
        containerMetaMap: {
          'container-1': {
            updatePolicyDeclarative: {
              env: {},
              label: { skipTags: ['a', 'b'], skipDigests: ['d'] },
            },
            updatePolicyOverrides: { skipTags: ['b', 'a', 'b'], skipDigests: ['d', 'd'] },
          },
        },
      });
      expect(harness.composable.selectedPolicyOverriddenFields.value.size).toBe(0);
    });

    it('flags a skip override that differs from the declared list', () => {
      const harness = selectedHarness({
        containerMetaMap: {
          'container-1': {
            updatePolicyDeclarative: { env: {}, label: { skipTags: ['a', 'b'] } },
            updatePolicyOverrides: { skipTags: ['a'] },
          },
        },
      });
      expect(harness.composable.selectedPolicyOverriddenFields.value).toEqual(
        new Set(['skipTags']),
      );
    });

    it('clears policy messages on reset', () => {
      const harness = selectedHarness();
      harness.composable.policyMessage.value = 'done';
      harness.composable.policyError.value = 'bad';
      harness.composable.resetPolicyMessages();
      expect(harness.composable.policyMessage.value).toBeNull();
      expect(harness.composable.policyError.value).toBeNull();
    });
  });

  describe('applying a policy', () => {
    it('refuses to act while container actions are disabled', async () => {
      const harness = selectedHarness({
        containerActionsEnabled: false,
        containerActionsDisabledReason: 'Actions are off',
      });
      harness.composable.policyMessage.value = 'stale';

      await harness.composable.skipCurrentForSelected();

      expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
      expect(harness.composable.policyError.value).toBe('Actions are off');
      expect(harness.composable.policyMessage.value).toBeNull();
      expect(harness.skippedUpdates.value.size).toBe(0);
      expect(harness.refreshActionTabData).not.toHaveBeenCalled();
      expect(harness.loadContainers).not.toHaveBeenCalled();
    });

    it('returns false from applyPolicy while disabled', async () => {
      const harness = selectedHarness({ containerActionsEnabled: false });
      await expect(
        harness.composable.applyPolicy(makeContainer(), 'snooze', {}, 'msg'),
      ).resolves.toBe(false);
    });

    it('tracks the in-flight action and blocks a second one until it settles', async () => {
      const pending = deferred();
      mocks.updateContainerPolicy.mockReturnValueOnce(pending.promise);
      const harness = selectedHarness();

      const first = harness.composable.snoozeSelected(3);
      expect(harness.composable.policyInProgress.value).toBe('snooze:web');

      await expect(
        harness.composable.applyPolicy(makeContainer(), 'unsnooze', {}, 'msg'),
      ).resolves.toBe(false);
      expect(mocks.updateContainerPolicy).toHaveBeenCalledTimes(1);

      pending.resolve();
      await first;
      expect(harness.composable.policyInProgress.value).toBeNull();
      expect(harness.composable.policyMessage.value).toBe('Snoozed updates for 3 days');
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Snoozed updates for 3 days');
      expect(harness.loadContainers).toHaveBeenCalledTimes(1);
    });

    it('reports a failed update with the server message and the container name', async () => {
      mocks.updateContainerPolicy.mockRejectedValueOnce(new Error('boom'));
      const harness = selectedHarness();

      const applied = await harness.composable.applyPolicy(makeContainer(), 'snooze', {}, 'msg');

      expect(applied).toBe(false);
      expect(harness.composable.policyError.value).toBe('boom');
      expect(harness.composable.policyInProgress.value).toBeNull();
      expect(mocks.toastError).toHaveBeenCalledWith('Policy update failed: web', 'boom');
      expect(harness.loadContainers).not.toHaveBeenCalled();
    });

    it('falls back to the generic failure detail for a non-error rejection', async () => {
      mocks.updateContainerPolicy.mockRejectedValueOnce({ code: 500 });
      const harness = selectedHarness();

      await harness.composable.unsnoozeSelected();

      expect(harness.composable.policyError.value).toBe('Failed to update policy');
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Policy update failed: web',
        'Failed to update policy',
      );
    });

    it('keeps the skipped mark when skipping the current update succeeds', async () => {
      const harness = selectedHarness();
      await harness.composable.skipCurrentForSelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Skipped current update for web');
      expect(harness.skippedUpdates.value.has('container-1')).toBe(true);
      expect(harness.refreshActionTabData).toHaveBeenCalledTimes(1);
    });
  });

  describe('snooze actions', () => {
    it.each([
      [1, 'Snoozed updates for 1 day'],
      [3, 'Snoozed updates for 3 days'],
    ])('snoozes for %i day(s) with the matching toast', async (days, message) => {
      const harness = selectedHarness();
      await harness.composable.snoozeSelected(days);
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'snooze', { days });
      expect(mocks.toastSuccess).toHaveBeenCalledWith(message);
    });

    it('snoozes until the chosen date and names it in the toast', async () => {
      const harness = selectedHarness();
      harness.composable.snoozeDateInput.value = '2099-04-14';
      await harness.composable.snoozeSelectedUntilDate();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'snooze', {
        snoozeUntil: new Date('2099-04-14T23:59:59').toISOString(),
      });
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Snoozed until 2099-04-14');
    });

    it('rejects an invalid snooze date without calling the service', async () => {
      const harness = selectedHarness();
      harness.composable.snoozeDateInput.value = '2099-02-31';
      await harness.composable.snoozeSelectedUntilDate();
      expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
      expect(harness.composable.policyError.value).toBe('Select a valid snooze date');
    });

    it('clears the snooze', async () => {
      const harness = selectedHarness();
      await harness.composable.unsnoozeSelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'unsnooze', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Snooze cleared');
    });
  });

  describe('clearing policy', () => {
    it('clears skips and forgets the skipped mark', async () => {
      const harness = selectedHarness();
      harness.skippedUpdates.value.add('container-1');
      await harness.composable.clearSkipsSelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear-skips', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Skipped updates cleared');
      expect(harness.skippedUpdates.value.has('container-1')).toBe(false);
    });

    it('clears the whole policy and forgets the skipped mark', async () => {
      const harness = selectedHarness();
      harness.skippedUpdates.value.add('container-1');
      await harness.composable.clearPolicySelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Update policy cleared');
      expect(harness.skippedUpdates.value.has('container-1')).toBe(false);
    });

    it('clears the maturity policy', async () => {
      const harness = selectedHarness();
      await harness.composable.clearMaturityPolicySelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
        'container-1',
        'clear-maturity-policy',
        {},
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Maturity policy cleared');
    });
  });

  describe('setting the maturity policy', () => {
    it.each([
      ['mature', 1, 'Maturity policy set to mature-only (1 day)'],
      ['mature', 5, 'Maturity policy set to mature-only (5 days)'],
      ['all', 1, 'Maturity policy set to allow all updates'],
      ['all', 5, 'Maturity policy set to allow all updates'],
    ] as const)('saves mode %s at %i day(s) with the matching toast', async (mode, days, toast) => {
      const harness = selectedHarness();
      harness.composable.maturityMinAgeDaysInput.value = days;
      harness.composable.maturitySkipReleasesInput.value = 2;
      harness.composable.maturityReleaseFallbackDaysInput.value = 9;

      await harness.composable.setMaturityPolicySelected(mode);

      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
        'container-1',
        'set-maturity-policy',
        {
          mode,
          minAgeDays: days,
          skipReleases: 2,
          releaseFallbackDays: 9,
        },
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith(toast);
    });

    it('rejects an out-of-range maturity age', async () => {
      const harness = selectedHarness();
      harness.composable.maturityMinAgeDaysInput.value = 0;
      await harness.composable.setMaturityPolicySelected('mature');
      expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
      expect(harness.composable.policyError.value).toBe(
        'Enter a maturity age between 1 and 365 days',
      );
    });

    it.each([
      [101, 4, 'Use a whole release count from 0 to 100.'],
      [2, 366, 'Use whole fallback days from 0 to 365.'],
      [101, 366, 'Use a whole release count from 0 to 100.'],
    ])(
      'reports the right validation for releases=%i fallback=%i',
      async (releases, fallback, message) => {
        const harness = selectedHarness();
        harness.composable.maturitySkipReleasesInput.value = releases;
        harness.composable.maturityReleaseFallbackDaysInput.value = fallback;
        await harness.composable.setMaturityPolicySelected('mature');
        expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
        expect(harness.composable.policyError.value).toBe(message);
      },
    );
  });

  describe('reverting and removing', () => {
    const FIELD_KEY = 'containerComponents.fullPageActions.skippedTags';

    async function revertWithLabel(label: string) {
      const original = i18n.global.t(FIELD_KEY);
      i18n.global.mergeLocaleMessage('en', {
        containerComponents: { fullPageActions: { skippedTags: label } },
      });
      try {
        const harness = selectedHarness();
        await harness.composable.revertPolicySelected('skipTags');
        return harness;
      } finally {
        i18n.global.mergeLocaleMessage('en', {
          containerComponents: { fullPageActions: { skippedTags: original } },
        });
      }
    }

    it('reverts a single field and names it without the trailing colon', async () => {
      await revertWithLabel('Skipped tags:');
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
        'container-1',
        'revert-to-declarative',
        { field: 'skipTags' },
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Reverted Skipped tags to inherited policy');
    });

    it.each([
      ['Skipped tags:  ', 'Skipped tags'],
      ['Skipped tags: ', 'Skipped tags'],
      ['タグ：', 'タグ'],
      ['タグ： ', 'タグ'],
      ['Foo: bar:', 'Foo: bar'],
    ])('strips only the trailing colon run from %j', async (label, expected) => {
      await revertWithLabel(label);
      expect(mocks.toastSuccess).toHaveBeenCalledWith(`Reverted ${expected} to inherited policy`);
    });

    it.each([
      ['maturityMode', 'Maturity'],
      ['maturityMinAgeDays', 'Maturity'],
      ['maturitySkipReleases', 'Early releases to skip'],
      ['maturityReleaseFallbackDays', 'Age fallback (days)'],
      ['skipTags', 'Skipped tags'],
      ['skipDigests', 'Skipped digests'],
    ] as const)('names the %s field with its own label when reverting it', async (field, label) => {
      const harness = selectedHarness();
      await harness.composable.revertPolicySelected(field);
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
        'container-1',
        'revert-to-declarative',
        { field },
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith(`Reverted ${label} to inherited policy`);
    });

    it('reverts every override when no field is given', async () => {
      const harness = selectedHarness();
      await harness.composable.revertPolicySelected();
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
        'container-1',
        'revert-to-declarative',
        {},
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Reverted all overrides to inherited policy');
    });

    it.each([
      ['tag', 'latest', 'removeSkipTagSelected'],
      ['digest', 'sha256:abc', 'removeSkipDigestSelected'],
    ] as const)('removes a skipped %s and forgets the skipped mark', async (kind, value, fn) => {
      const harness = selectedHarness();
      harness.skippedUpdates.value.add('container-1');
      await harness.composable[fn](value);
      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'remove-skip', {
        kind,
        value,
      });
      expect(mocks.toastSuccess).toHaveBeenCalledWith(`Removed skipped ${kind} ${value}`);
      expect(harness.skippedUpdates.value.has('container-1')).toBe(false);
    });

    it('ignores an empty skip value', async () => {
      const harness = selectedHarness();
      await harness.composable.removeSkipTagSelected('');
      await harness.composable.removeSkipDigestSelected('');
      expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
    });

    it('does nothing when no container is selected', async () => {
      const harness = createHarness();
      await harness.composable.snoozeSelected(2);
      await harness.composable.removeSkipTagSelected('latest');
      expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
    });
  });
});
