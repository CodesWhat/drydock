import { ref } from 'vue';
import {
  isValidIconSlug,
  LABEL_OVERRIDE_GROUPS,
  parseIconValue,
  useLabelOverrides,
  validateDisplayNameDraft,
} from '@/composables/useLabelOverrides';
import {
  getLabelOverrides,
  LabelOverrideHttpError,
  type LabelOverrideSnapshot,
  patchLabelOverrides,
} from '@/services/label-override';

vi.mock('@/services/label-override', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/label-override')>()),
  getLabelOverrides: vi.fn(),
  patchLabelOverrides: vi.fn(),
  resetLabelOverrides: vi.fn(),
}));

function snapshot(overrides: Partial<LabelOverrideSnapshot> = {}): LabelOverrideSnapshot {
  return {
    containerId: 'c1',
    scope: { kind: 'container', agent: null, watcher: 'local', name: 'web', appliesTo: [] },
    overrideId: 'o1',
    revision: 2,
    readOnlyReason: null,
    agentEnforcedActionRouting: false,
    fields: {} as LabelOverrideSnapshot['fields'],
    warnings: [],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.mocked(getLabelOverrides).mockReset();
  vi.mocked(patchLabelOverrides).mockReset();
});

describe('label override groups', () => {
  it('lists every field of every group in order', () => {
    expect(LABEL_OVERRIDE_GROUPS).toEqual([
      { id: 'display', fields: ['displayName', 'displayIcon'] },
      { id: 'dependencies', fields: ['dependsOn', 'dependsOnAction'] },
      {
        id: 'notification',
        fields: ['notificationTriggerInclude', 'notificationTriggerExclude'],
      },
      {
        id: 'action',
        fields: ['actionTriggerInclude', 'actionTriggerExclude', 'actionTriggerAuto'],
      },
    ]);
  });
});

describe('display name boundaries', () => {
  it.each([
    ['the last C0 control', '\u001f'],
    ['DEL', '\u007f'],
    ['the last C1 control', '\u009f'],
    ['the first bidi embedding mark', '‪'],
    ['the first bidi isolate mark', '⁦'],
    ['the last bidi isolate mark', '⁩'],
  ])('rejects %s inside a name', (_label, character) => {
    expect(validateDisplayNameDraft(`a${character}b`)).toBe('invalidCharacters');
  });

  it.each([
    ['a space', ' '],
    ['a no-break space', ' '],
    ['a paragraph separator', ' '],
    ['a narrow no-break space', ' '],
    ['the code point before the isolates', '⁥'],
    ['the code point after the isolates', '⁪'],
  ])('accepts %s inside a name', (_label, character) => {
    expect(validateDisplayNameDraft(`a${character}b`)).toBeNull();
  });
});

describe('icon slugs', () => {
  it.each([
    ['a leading dot', '.sonarr'],
    ['a leading dash', '-sonarr'],
    ['a leading underscore', '_sonarr'],
    ['a leading space', ' sonarr'],
    ['a leading symbol', '!sonarr'],
    ['a symbol in the middle', 'sonar!r'],
    ['a trailing space', 'sonarr '],
    ['a trailing newline', 'sonarr\n'],
  ])('rejects %s', (_label, slug) => {
    expect(isValidIconSlug(slug)).toBe(false);
  });

  it.each(['x', '9a', 'a.b_c-d', 'Sonarr', 'sonarr'])('accepts %s', (slug) => {
    expect(isValidIconSlug(slug)).toBe(true);
  });

  it('only parses a provider prefix that starts the value and a slug that runs to the end', () => {
    expect(parseIconValue('xsh:logo')).toBeNull();
    expect(parseIconValue('dish:logo')).toBeNull();
    expect(parseIconValue('sh:abc\ndef')).toBeNull();
    expect(parseIconValue('sh:')).toBeNull();
    expect(parseIconValue('hl-a.b')).toEqual({ provider: 'hl', slug: 'a.b' });
  });
});

describe('useLabelOverrides initial state', () => {
  it('starts idle with nothing loaded, failed or locked', () => {
    const state = useLabelOverrides(ref('c1'));

    expect(state.snapshot.value).toBeNull();
    expect(state.loading.value).toBe(false);
    expect(state.loadError.value).toBe('');
    expect(state.notOverridable.value).toBe('');
    expect(state.saving.value).toBe(false);
    expect(state.writeForbidden.value).toBe(false);
    expect(state.needsReload.value).toBe(false);
    expect(state.readOnly.value).toBe(false);
    expect(state.warnings.value).toEqual([]);
  });
});

describe('useLabelOverrides stale loads', () => {
  it('discards a result for a container that changed with no newer load', async () => {
    const slow = deferred<LabelOverrideSnapshot>();
    vi.mocked(getLabelOverrides).mockReturnValueOnce(slow.promise);
    const id = ref('c1');
    const state = useLabelOverrides(id);
    const pending = state.load();

    id.value = 'c2';
    slow.resolve(snapshot({ revision: 1 }));
    await pending;

    expect(state.snapshot.value).toBeNull();
  });

  it('discards a failure for a container that changed with no newer load', async () => {
    const slow = deferred<LabelOverrideSnapshot>();
    vi.mocked(getLabelOverrides).mockReturnValueOnce(slow.promise);
    const id = ref('c1');
    const state = useLabelOverrides(id);
    const pending = state.load();

    id.value = 'c2';
    slow.reject(new Error('late'));
    await pending;

    expect(state.loadError.value).toBe('');
    expect(state.notOverridable.value).toBe('');
  });

  it('discards an older result when a newer load for the same container finished first', async () => {
    const older = deferred<LabelOverrideSnapshot>();
    vi.mocked(getLabelOverrides)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(snapshot({ revision: 9 }));
    const state = useLabelOverrides(ref('c1'));
    const first = state.load();
    await state.load();

    older.resolve(snapshot({ revision: 1 }));
    await first;

    expect(state.snapshot.value?.revision).toBe(9);
  });

  it('discards an older failure when a newer load for the same container finished first', async () => {
    const older = deferred<LabelOverrideSnapshot>();
    vi.mocked(getLabelOverrides)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(snapshot({ revision: 9 }));
    const state = useLabelOverrides(ref('c1'));
    const first = state.load();
    await state.load();

    older.reject(new Error('late'));
    await first;

    expect(state.snapshot.value?.revision).toBe(9);
    expect(state.loadError.value).toBe('');
  });

  it('keeps loading on while an older load finishes under a newer one', async () => {
    const older = deferred<LabelOverrideSnapshot>();
    const newer = deferred<LabelOverrideSnapshot>();
    vi.mocked(getLabelOverrides)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const state = useLabelOverrides(ref('c1'));
    const first = state.load();
    const second = state.load();

    older.resolve(snapshot({ revision: 1 }));
    await first;
    expect(state.loading.value).toBe(true);
    expect(state.snapshot.value).toBeNull();

    newer.resolve(snapshot({ revision: 2 }));
    await second;
    expect(state.loading.value).toBe(false);
    expect(state.snapshot.value?.revision).toBe(2);
  });
});

describe('useLabelOverrides load failures', () => {
  it('shows a non-conflict HTTP failure as a load error, not as not overridable', async () => {
    vi.mocked(getLabelOverrides).mockRejectedValue(new LabelOverrideHttpError(500, 'boom'));
    const state = useLabelOverrides(ref('c1'));

    await state.load();

    expect(state.loadError.value).toBe('boom');
    expect(state.notOverridable.value).toBe('');
  });
});

describe('useLabelOverrides write failure flags', () => {
  async function failWith(error: unknown) {
    vi.mocked(getLabelOverrides).mockResolvedValue(snapshot());
    vi.mocked(patchLabelOverrides).mockRejectedValue(error);
    const state = useLabelOverrides(ref('c1'));
    await state.load();
    const outcome = await state.saveField('displayName', 'TV');
    return { state, outcome };
  }

  it.each([
    ['a validation failure', new LabelOverrideHttpError(400, 'bad')],
    ['a missing container', new LabelOverrideHttpError(404, 'gone')],
    ['a dependency cycle', new LabelOverrideHttpError(422, 'cycle', { cycle: ['a', 'b'] })],
  ])('leaves the panel editable after %s', async (_label, error) => {
    const { state } = await failWith(error);

    expect(state.readOnly.value).toBe(false);
    expect(state.writeForbidden.value).toBe(false);
    expect(state.notOverridable.value).toBe('');
    expect(state.needsReload.value).toBe(false);
  });

  it.each([
    ['a stale revision', new LabelOverrideHttpError(409, 'stale', { snapshot: snapshot() })],
    ['a network failure', new Error('offline')],
  ])('asks for a reload but stays editable after %s', async (_label, error) => {
    const { state } = await failWith(error);

    expect(state.needsReload.value).toBe(true);
    expect(state.readOnly.value).toBe(false);
    expect(state.notOverridable.value).toBe('');
  });

  it('goes read only without a reload prompt after a 403', async () => {
    const { state } = await failWith(new LabelOverrideHttpError(403, 'no'));

    expect(state.readOnly.value).toBe(true);
    expect(state.writeForbidden.value).toBe(true);
    expect(state.notOverridable.value).toBe('');
    expect(state.needsReload.value).toBe(false);
  });

  it('goes read only without a reload prompt for a rollback container', async () => {
    const { state } = await failWith(
      new LabelOverrideHttpError(409, 'rollback', { readOnlyReason: 'rollback-container' }),
    );

    expect(state.readOnly.value).toBe(true);
    expect(state.writeForbidden.value).toBe(false);
    expect(state.notOverridable.value).toBe('');
    expect(state.needsReload.value).toBe(false);
  });

  it('reports a container without an override scope without going read only', async () => {
    const { state } = await failWith(new LabelOverrideHttpError(409, 'No override scope'));

    expect(state.notOverridable.value).toBe('No override scope');
    expect(state.readOnly.value).toBe(false);
    expect(state.needsReload.value).toBe(false);
  });
});
