import { mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import type { Container } from '@/types/container';
import { useContainerPolicy } from '@/views/containers/useContainerPolicy';

const ACTIVE_SNOOZE_UNTIL = '2099-04-14T12:00:00.000Z';
// Relative-to-now so the tests stay in the "still recent" window regardless of the
// calendar date. Hardcoded dates were flaking whenever real time drifted past the
// maturity threshold.
const RECENT_UPDATE_DETECTED_AT = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    toasts: { value: [] },
    addToast: vi.fn(),
    dismissToast: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/services/container', () => ({
  updateContainerPolicy: vi.fn(),
}));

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

function createPolicyHarness(
  options: {
    containerActionsDisabledReason?: string;
    containerActionsEnabled?: boolean;
    containerIdMap?: Record<string, string>;
    containerMetaMap?: Record<string, unknown>;
    selectedContainer?: Container | null;
  } = {},
) {
  const selectedContainer = ref<Container | null>(options.selectedContainer ?? null);
  const containerMetaMap = ref<Record<string, unknown>>(options.containerMetaMap ?? {});
  const containerIdMap = ref<Record<string, string>>(options.containerIdMap ?? {});
  const skippedUpdates = ref(new Set<string>());
  const containerActionsEnabled = ref(options.containerActionsEnabled ?? true);
  const containerActionsDisabledReason = ref(
    options.containerActionsDisabledReason ?? 'Actions are disabled',
  );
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

  return {
    composable,
    containerActionsDisabledReason,
    containerActionsEnabled,
    containerIdMap,
    containerMetaMap,
    loadContainers,
    refreshActionTabData,
    wrapper,
    selectedContainer,
    skippedUpdates,
  };
}

describe('useContainerPolicy', () => {
  it('keeps the age requirement visible while both maturity gates are pending', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        'container-1': {
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5 },
          updateEligibility: {
            blockers: [
              { reason: 'maturity-not-reached', message: 'Waiting for age' },
              {
                reason: 'maturity-releases-not-reached',
                message: 'Waiting for releases',
                details: { evidenceAvailable: false },
              },
            ],
          },
        },
      },
    });
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity')).toBe(
      'Mature-only policy blocks updates younger than 5 days',
    );
    harness.wrapper.unmount();
  });
  it.each([
    [1, '1 day'],
    [21, '21 days'],
    [0, '7 days'],
  ])('shows the server candidate age of %i days and falls back on invalid data', (days, text) => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        'container-1': {
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          updateEligibility: {
            blockers: [
              { reason: 'maturity-not-reached', message: 'Waiting', details: { minAgeDays: days } },
            ],
          },
        },
      },
    });
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity')).toBe(
      `Mature-only policy blocks updates younger than ${text}`,
    );
    harness.wrapper.unmount();
  });
  it('adds the remaining time and local unlock date to the maturity tooltip', () => {
    const liftableAt = new Date(Date.now() + 90 * 60_000).toISOString();
    const harness = createPolicyHarness({
      containerMetaMap: {
        'container-1': {
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5 },
          updateEligibility: {
            blockers: [{ reason: 'maturity-not-reached', message: 'Waiting', liftableAt }],
          },
        },
      },
    });
    expect(harness.composable.getContainerListPolicyState('container-1').liftableAt).toBe(
      liftableAt,
    );
    const nowMs = Date.parse(liftableAt) - 90 * 60_000;
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity', nowMs)).toBe(
      `Mature-only policy blocks updates younger than 5 days. Unlocks in 1h 30m (${new Date(liftableAt).toLocaleString()})`,
    );
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity')).toBe(
      'Mature-only policy blocks updates younger than 5 days',
    );
    harness.wrapper.unmount();
  });

  it('skips the countdown when the liftableAt timestamp is unparseable', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        'container-1': {
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5 },
          updateEligibility: {
            blockers: [{ reason: 'maturity-not-reached', message: 'Waiting', liftableAt: 'bad' }],
          },
        },
      },
    });
    expect(harness.composable.getContainerListPolicyState('container-1').liftableAt).toBe(
      undefined,
    );
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity', Date.now())).toBe(
      'Mature-only policy blocks updates younger than 5 days',
    );
    harness.wrapper.unmount();
  });

  it('compares release overrides against group values and retains explicit zero ownership', async () => {
    const baseline = { maturitySkipReleases: 2, maturityReleaseFallbackDays: 10 };
    const meta = {
      groupPolicy: {
        id: 'p1',
        group: 'payments',
        revision: 1,
        updatePolicy: baseline,
        actions: {},
      },
      updatePolicyDeclarative: { env: {}, label: {} },
      updatePolicy: {
        maturityMode: 'mature',
        maturitySkipReleases: 0,
        maturityReleaseFallbackDays: 20,
      },
      updatePolicyOverrides: { maturitySkipReleases: 0, maturityReleaseFallbackDays: 20 },
      updatePolicySources: {
        maturitySkipReleases: 'override',
        maturityReleaseFallbackDays: 'override',
      },
    };
    const harness = createPolicyHarness({
      selectedContainer: makeContainer(),
      containerMetaMap: { 'container-1': meta },
    });
    expect(harness.composable.selectedPolicyOverriddenFields.value).toEqual(
      new Set(['maturitySkipReleases', 'maturityReleaseFallbackDays']),
    );
    harness.containerMetaMap.value = {
      'container-1': { ...meta, updatePolicyOverrides: baseline },
    };
    await nextTick();
    expect(harness.composable.selectedPolicyOverriddenFields.value.size).toBe(0);
    expect(harness.composable.selectedPolicyOverrideFields.value.size).toBe(2);
    harness.containerMetaMap.value = {
      'container-1': {
        ...meta,
        updatePolicyOverrides: {},
        updatePolicySources: {
          maturitySkipReleases: 'group',
          maturityReleaseFallbackDays: 'group',
        },
      },
    };
    await nextTick();
    expect(harness.composable.selectedPolicyGroupFields.value).toEqual(
      new Set(['maturitySkipReleases', 'maturityReleaseFallbackDays']),
    );
    harness.wrapper.unmount();
  });
  it.each(['maturitySkipReleases', 'maturityReleaseFallbackDays'])(
    'compares an invalid %s override against the disabled default',
    (field) => {
      const harness = createPolicyHarness({
        selectedContainer: makeContainer(),
        containerMetaMap: {
          'container-1': {
            updatePolicyOverrides: { [field]: 'invalid' },
          },
        },
      });
      expect(harness.composable.selectedPolicyOverrideFields.value).toEqual(new Set([field]));
      expect(harness.composable.selectedPolicyOverriddenFields.value.size).toBe(0);
      harness.wrapper.unmount();
    },
  );
  it('uses the release-count explanation in list tooltips after the day gate passes', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        'container-1': {
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5, maturitySkipReleases: 2 },
          updateEligibility: {
            blockers: [
              {
                reason: 'maturity-releases-not-reached',
                message: 'Waiting',
                details: {
                  evidenceAvailable: true,
                  family: '2',
                  earlierReleases: 1,
                  requiredReleases: 2,
                },
              },
            ],
          },
        },
      },
    });
    expect(harness.composable.containerPolicyTooltip('container-1', 'maturity')).toBe(
      'Waiting for stable releases in family 2: 1 of 2 earlier releases available.',
    );
    harness.wrapper.unmount();
  });
  it('resets unsaved maturity drafts when selecting another container with identical saved values', async () => {
    const updatePolicy = {
      maturityMode: 'mature',
      maturityMinAgeDays: 5,
      maturitySkipReleases: 2,
      maturityReleaseFallbackDays: 10,
    };
    const harness = createPolicyHarness({
      selectedContainer: makeContainer(),
      containerMetaMap: { 'container-1': { updatePolicy }, 'container-2': { updatePolicy } },
    });
    harness.composable.maturityModeInput.value = 'all';
    harness.composable.maturityMinAgeDaysInput.value = 8;
    harness.composable.maturitySkipReleasesInput.value = 7;
    harness.composable.maturityReleaseFallbackDaysInput.value = 14;
    harness.selectedContainer.value = makeContainer({ id: 'container-2', name: 'other' });
    await nextTick();
    expect(harness.composable.maturitySkipReleasesInput.value).toBe(2);
    expect(harness.composable.maturityReleaseFallbackDaysInput.value).toBe(10);
    expect(harness.composable.maturityModeInput.value).toBe('mature');
    expect(harness.composable.maturityMinAgeDaysInput.value).toBe(5);
    harness.wrapper.unmount();
  });
  it('seeds release maturity controls from the effective policy and resets them on selection changes', async () => {
    const harness = createPolicyHarness({
      selectedContainer: makeContainer(),
      containerMetaMap: {
        'container-1': {
          updatePolicy: {
            maturityMode: 'mature',
            maturitySkipReleases: 2,
            maturityReleaseFallbackDays: 10,
          },
        },
      },
    });
    expect(harness.composable.selectedMaturitySkipReleases?.value).toBe(2);
    expect(harness.composable.selectedMaturityReleaseFallbackDays?.value).toBe(10);
    expect(harness.composable.maturitySkipReleasesInput?.value).toBe(2);
    expect(harness.composable.maturityReleaseFallbackDaysInput?.value).toBe(10);
    harness.selectedContainer.value = makeContainer({ id: 'other', name: 'other' });
    await nextTick();
    expect(harness.composable.maturitySkipReleasesInput?.value).toBe(0);
    expect(harness.composable.maturityReleaseFallbackDaysInput?.value).toBe(0);
    harness.wrapper.unmount();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves policy state from a name-keyed meta entry and builds the expected tooltips', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        web: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'digest' },
          updatePolicy: {
            maturityMode: 'all',
            skipTags: ['latest'],
            skipDigests: [],
            snoozeUntil: ACTIVE_SNOOZE_UNTIL,
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState({
      id: 'container-1',
      name: 'web',
    });

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: false,
        maturityMode: 'all',
        skipped: true,
        skipCount: 1,
        snoozed: true,
        snoozeUntil: ACTIVE_SNOOZE_UNTIL,
        updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
      }),
    );
    expect(
      harness.composable.containerPolicyTooltip({ id: 'container-1', name: 'web' }, 'skipped'),
    ).toBe('Skipped updates policy active (1 entry)');
    expect(
      harness.composable.containerPolicyTooltip({ id: 'container-1', name: 'web' }, 'maturity'),
    ).toBe('Maturity policy allows all updates');

    harness.wrapper.unmount();
  });

  it('uses the direct string key and does not mark maturity blocked when updateAvailable is not false', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        digestOnly: {
          updateAvailable: true,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'digest' },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('digestOnly');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: false,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );
    expect(harness.composable.containerPolicyTooltip('digestOnly', 'maturity')).toBe(
      'Mature-only policy active (7 days minimum age)',
    );

    harness.wrapper.unmount();
  });

  it('blocks mature-only updates when a suppressed digest update is still recent', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'tag' },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState({
      id: 'container-2',
      name: 'tagged',
    });

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );
    expect(
      harness.composable.containerPolicyTooltip({ id: 'container-2', name: 'tagged' }, 'maturity'),
    ).toBe('Mature-only policy blocks updates younger than 7 days');

    harness.wrapper.unmount();
  });

  it('local fallback uses a trusted publishedAt to clear the maturity gate even when updateDetectedAt is recent (#556)', () => {
    // No updateEligibility payload, so this exercises the local fallback branch.
    // updateDetectedAt alone (1 day ago) would still be gated at a 7-day minimum;
    // a trusted publishedAt from 10 days ago must be honored instead.
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          result: {
            publishedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
            publishedAtTrusted: true,
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: false,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('local fallback ignores an untrusted publishedAt and stays blocked on a recent updateDetectedAt (#556)', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          result: {
            publishedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
            // No publishedAtTrusted flag — must be ignored, not used to clear the gate.
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('local fallback falls back to firstSeenAt when updateDetectedAt is absent and clears the gate (#678)', () => {
    // No updateDetectedAt at all — only firstSeenAt, old enough to clear the
    // 7-day gate. Must mirror the app-side resolver's firstSeenAt fallback or
    // this local fallback drifts from the backend gate (#556/#678).
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          firstSeenAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: false,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('local fallback stays blocked on a recent firstSeenAt when updateDetectedAt is absent (#678)', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          firstSeenAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('local fallback ignores an invalid firstSeenAt value, not resolving a clock from it (#678)', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          firstSeenAt: 'not-a-date',
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    // No resolvable clock at all — undefined startMs still means "gated".
    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('prefers a backend maturity-not-reached verdict over an unblocked legacy computation (#display-honesty)', () => {
    // maturityMode 'all' can never legacy-block (the local formula only fires for
    // 'mature'), so a blocked result here can only come from the backend verdict.
    const harness = createPolicyHarness({
      containerMetaMap: {
        web: {
          updateAvailable: true,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'digest' },
          updatePolicy: { maturityMode: 'all' },
          updateEligibility: {
            blockers: [{ reason: 'maturity-not-reached' }],
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('web');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'all',
      }),
    );

    harness.wrapper.unmount();
  });

  it('prefers a backend non-blocked verdict over a blocked legacy computation, ignoring malformed blocker entries (#display-honesty)', () => {
    // Legacy computation alone (mature mode + suppressed recent tag update) would
    // report blocked=true here; the backend eligibility payload says otherwise and
    // must win. The blockers array also carries a falsy entry and a non-object entry
    // to exercise every guard in findBackendMaturityBlocked()'s .some() predicate.
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'tag' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          updateEligibility: {
            blockers: [null, 'not-an-object', { reason: 'skip-tag' }],
          },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: false,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('falls back to the legacy computation when updateEligibility.blockers is present but not an array (#display-honesty)', () => {
    const harness = createPolicyHarness({
      containerMetaMap: {
        tagged: {
          updateAvailable: false,
          updateDetectedAt: RECENT_UPDATE_DETECTED_AT,
          updateKind: { kind: 'digest' },
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          updateEligibility: { blockers: 'not-an-array' },
        },
      },
    });

    const state = harness.composable.getContainerListPolicyState('tagged');

    expect(state).toEqual(
      expect.objectContaining({
        maturityBlocked: true,
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
      }),
    );

    harness.wrapper.unmount();
  });

  it('syncs selected policy state from name and id lookups as the selection changes', async () => {
    const harness = createPolicyHarness({
      selectedContainer: makeContainer({ id: 'web-id', name: 'web' }),
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: ['latest'],
            skipDigests: ['sha256:abc'],
            snoozeUntil: ACTIVE_SNOOZE_UNTIL,
            maturityMode: 'mature',
            maturityMinAgeDays: 9,
          },
        },
        'api-id': {
          updatePolicy: {
            skipTags: [],
            skipDigests: ['sha256:def'],
            maturityMode: 'all',
            maturityMinAgeDays: 4,
          },
        },
      },
    });

    expect(harness.composable.selectedUpdatePolicy.value).toEqual(
      expect.objectContaining({
        skipTags: ['latest'],
        skipDigests: ['sha256:abc'],
        snoozeUntil: ACTIVE_SNOOZE_UNTIL,
        maturityMode: 'mature',
        maturityMinAgeDays: 9,
      }),
    );
    expect(harness.composable.selectedSkipTags.value).toEqual(['latest']);
    expect(harness.composable.selectedSkipDigests.value).toEqual(['sha256:abc']);
    expect(harness.composable.selectedSnoozeUntil.value).toBe(ACTIVE_SNOOZE_UNTIL);
    expect(harness.composable.selectedMaturityMode.value).toBe('mature');
    expect(harness.composable.selectedHasMaturityPolicy.value).toBe(true);
    expect(harness.composable.selectedMaturityMinAgeDays.value).toBe(9);
    expect(harness.composable.snoozeDateInput.value).toBe('2099-04-14');
    expect(harness.composable.maturityModeInput.value).toBe('mature');
    expect(harness.composable.maturityMinAgeDaysInput.value).toBe(9);

    harness.selectedContainer.value = makeContainer({ id: 'api-id', name: 'api' });
    await nextTick();

    expect(harness.composable.selectedUpdatePolicy.value).toEqual(
      expect.objectContaining({
        skipTags: [],
        skipDigests: ['sha256:def'],
        maturityMode: 'all',
        maturityMinAgeDays: 4,
      }),
    );
    expect(harness.composable.selectedSkipTags.value).toEqual([]);
    expect(harness.composable.selectedSkipDigests.value).toEqual(['sha256:def']);
    expect(harness.composable.selectedSnoozeUntil.value).toBeUndefined();
    expect(harness.composable.selectedMaturityMode.value).toBe('all');
    expect(harness.composable.selectedHasMaturityPolicy.value).toBe(true);
    expect(harness.composable.selectedMaturityMinAgeDays.value).toBe(4);
    expect(harness.composable.snoozeDateInput.value).toBe('');
    expect(harness.composable.maturityModeInput.value).toBe('all');
    expect(harness.composable.maturityMinAgeDaysInput.value).toBe(4);

    harness.wrapper.unmount();
  });
  describe('group policy attribution', () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const groupPolicy = {
      id: 'policy-1',
      group: 'payments',
      revision: 3,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 14, skipTags: ['1.9.9'] },
      actions: {},
    };

    it('exposes the group name and the fields the server attributed to the group', () => {
      const harness = createPolicyHarness({
        selectedContainer: container,
        containerMetaMap: {
          'container-1': {
            groupPolicy,
            updatePolicySources: {
              maturityMode: 'group',
              maturityMinAgeDays: 'group',
              skipTags: 'label',
              skipDigests: 'default',
            },
          },
        },
      });

      expect(harness.composable.selectedPolicyGroupName.value).toBe('payments');
      expect(harness.composable.selectedPolicyGroupFields.value).toEqual(
        new Set(['maturityMode', 'maturityMinAgeDays']),
      );
      harness.wrapper.unmount();
    });

    it('shows no group attribution without a snapshot or without group sources', () => {
      const noSnapshot = createPolicyHarness({
        selectedContainer: container,
        containerMetaMap: { 'container-1': { updatePolicySources: { skipTags: 'group' } } },
      });
      expect(noSnapshot.composable.selectedPolicyGroupName.value).toBeUndefined();
      expect(noSnapshot.composable.selectedPolicyGroupFields.value).toEqual(new Set());
      noSnapshot.wrapper.unmount();

      const noSources = createPolicyHarness({
        selectedContainer: container,
        containerMetaMap: { 'container-1': { groupPolicy: { ...groupPolicy, group: '' } } },
      });
      expect(noSources.composable.selectedPolicyGroupName.value).toBeUndefined();
      expect(noSources.composable.selectedPolicyGroupFields.value).toEqual(new Set());
      noSources.wrapper.unmount();
    });

    it('uses the group value, not the global one, as the revert baseline', () => {
      const harness = createPolicyHarness({
        selectedContainer: container,
        containerMetaMap: {
          'container-1': {
            groupPolicy,
            updatePolicyDeclarative: { env: { maturityMode: 'all' }, label: {} },
            updatePolicyOverrides: {
              maturityMode: 'mature',
              maturityMinAgeDays: 7,
              skipTags: ['1.9.9'],
            },
          },
        },
      });

      // mature equals the group value (not flagged); 7 differs from the group's 14;
      // skipTags equals the group list.
      expect(harness.composable.selectedPolicyOverriddenFields.value).toEqual(
        new Set(['maturityMinAgeDays']),
      );
      harness.wrapper.unmount();
    });

    it('lets a label beat the group in the baseline', () => {
      const harness = createPolicyHarness({
        selectedContainer: container,
        containerMetaMap: {
          'container-1': {
            groupPolicy,
            updatePolicyDeclarative: { env: {}, label: { maturityMode: 'all' } },
            updatePolicyOverrides: { maturityMode: 'mature' },
          },
        },
      });

      expect(harness.composable.selectedPolicyOverriddenFields.value).toEqual(
        new Set(['maturityMode']),
      );
      harness.wrapper.unmount();
    });
  });
});
