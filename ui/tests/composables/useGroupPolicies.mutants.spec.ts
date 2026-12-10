import { i18n } from '@/boot/i18n';
import {
  buildGroupPolicyBody,
  draftFromPolicy,
  type GroupPolicyDraft,
  useGroupPolicies,
} from '@/composables/useGroupPolicies';
import { getContainerGroups } from '@/services/container';
import {
  createGroupPolicy,
  type GroupPolicy,
  GroupPolicyHttpError,
  listGroupPolicies,
} from '@/services/group-policy';
import { getAllTriggers } from '@/services/trigger';

vi.mock('@/services/group-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/group-policy')>()),
  listGroupPolicies: vi.fn(),
  createGroupPolicy: vi.fn(),
  replaceGroupPolicy: vi.fn(),
  deleteGroupPolicy: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getContainerGroups: vi.fn() }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: vi.fn() }));

function policy(overrides: Partial<GroupPolicy> = {}): GroupPolicy {
  return {
    id: 'p1',
    group: 'payments',
    revision: 2,
    updatePolicy: { maturityMode: 'mature' },
    actions: {},
    createdAt: '',
    createdBy: 'user:scott',
    updatedAt: '',
    updatedBy: 'user:scott',
    members: { count: 3, agents: [null, 'edge1'] },
    ...overrides,
  };
}

function emptyDraft(overrides: Partial<GroupPolicyDraft> = {}): GroupPolicyDraft {
  return {
    maturityMode: '',
    minAgeDays: '',
    skipReleases: '',
    releaseFallbackDays: '',
    skipTags: '',
    skipDigests: '',
    updateMode: '',
    exclude: '',
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(listGroupPolicies).mockReset().mockResolvedValue([]);
  vi.mocked(getContainerGroups).mockReset().mockResolvedValue([]);
  vi.mocked(getAllTriggers).mockReset().mockResolvedValue([]);
  vi.mocked(createGroupPolicy).mockReset();
});

describe('draftFromPolicy mutation guards', () => {
  it('stringifies every maturity number, including zero', () => {
    const draft = draftFromPolicy(
      policy({
        updatePolicy: {
          maturityMinAgeDays: 7,
          maturitySkipReleases: 0,
          maturityReleaseFallbackDays: 14,
        },
      }),
    );
    expect(draft.minAgeDays).toBe('7');
    expect(draft.skipReleases).toBe('0');
    expect(draft.releaseFallbackDays).toBe('14');
  });

  it('leaves unset maturity numbers empty', () => {
    const draft = draftFromPolicy(policy({ updatePolicy: {} }));
    expect(draft.minAgeDays).toBe('');
    expect(draft.skipReleases).toBe('');
    expect(draft.releaseFallbackDays).toBe('');
  });

  it('joins list fields one entry per line', () => {
    const draft = draftFromPolicy(
      policy({
        updatePolicy: { skipTags: ['a', 'b'], skipDigests: ['sha256:1', 'sha256:2'] },
        actions: { exclude: ['docker.local', 'slack.ops'] },
      }),
    );
    expect(draft.skipTags).toBe('a\nb');
    expect(draft.skipDigests).toBe('sha256:1\nsha256:2');
    expect(draft.exclude).toBe('docker.local\nslack.ops');
  });
});

describe('buildGroupPolicyBody mutation guards', () => {
  it('sends every maturity number as a number', () => {
    const body = buildGroupPolicyBody(
      emptyDraft({ minAgeDays: ' 5 ', skipReleases: '2', releaseFallbackDays: ' 30' }),
    );
    expect(body.updatePolicy).toEqual({
      maturityMinAgeDays: 5,
      maturitySkipReleases: 2,
      maturityReleaseFallbackDays: 30,
    });
  });

  it('omits maturity numbers that are only whitespace', () => {
    const body = buildGroupPolicyBody(
      emptyDraft({ minAgeDays: '   ', skipReleases: ' \t', releaseFallbackDays: '  ' }),
    );
    expect(body.updatePolicy).toEqual({});
  });
});

describe('useGroupPolicies state mutation guards', () => {
  it('starts idle with empty suggestions and no error', () => {
    const state = useGroupPolicies();
    expect(state.triggerSuggestions.value).toEqual([]);
    expect(state.loading.value).toBe(false);
    expect(state.loadError.value).toBe('');
    expect(state.saving.value).toBe(false);
    expect(state.writeForbidden.value).toBe(false);
  });

  it('is loading while the lists are in flight', async () => {
    let release: (value: GroupPolicy[]) => void = () => {};
    vi.mocked(listGroupPolicies).mockReturnValue(new Promise((resolve) => (release = resolve)));
    const state = useGroupPolicies();

    const pending = state.load();
    expect(state.loading.value).toBe(true);

    release([]);
    await pending;
    expect(state.loading.value).toBe(false);
  });

  it('empties the trigger suggestions when a reload fails', async () => {
    vi.mocked(getAllTriggers).mockResolvedValue([
      { id: 'docker.local', type: 'docker' },
      { id: 'dockercompose.stack', type: 'dockercompose' },
    ] as never);
    const state = useGroupPolicies();
    await state.load();
    expect(state.triggerSuggestions.value).toEqual(['docker.local', 'dockercompose.stack']);

    vi.mocked(listGroupPolicies).mockRejectedValue(new Error('boom'));
    await state.load();
    expect(state.triggerSuggestions.value).toEqual([]);
  });

  it('reports the translated unknown-error message for a rejected concurrent write', async () => {
    let release: (value: never) => void = () => {};
    vi.mocked(createGroupPolicy).mockReturnValue(new Promise((resolve) => (release = resolve)));
    const state = useGroupPolicies();
    const body = { updatePolicy: {}, actions: {} };
    const first = state.create('a', body);
    const second = await state.create('a', body);

    const expected = i18n.global.t('groupPolicyEditor.errors.unknown');
    expect(expected).not.toBe('');
    expect(second).toEqual({
      ok: false,
      failure: { kind: 'unknown', message: expected, field: 'form' },
    });
    release({ policy: policy(), applied: { members: 0 }, warnings: [] } as never);
    await first;
  });

  it.each([
    [400, false],
    [404, false],
    [409, false],
    [401, true],
    [403, true],
  ])('sets writeForbidden for a %i failure only when forbidden (%s)', async (status, forbidden) => {
    vi.mocked(createGroupPolicy).mockRejectedValue(new GroupPolicyHttpError(status, 'nope'));
    const state = useGroupPolicies();
    await state.create('a', { updatePolicy: {}, actions: {} });
    expect(state.writeForbidden.value).toBe(forbidden);
  });

  it('does not flag writes as forbidden for a non-HTTP failure', async () => {
    vi.mocked(createGroupPolicy).mockRejectedValue(new Error('network'));
    const state = useGroupPolicies();
    await state.create('a', { updatePolicy: {}, actions: {} });
    expect(state.writeForbidden.value).toBe(false);
  });
});
