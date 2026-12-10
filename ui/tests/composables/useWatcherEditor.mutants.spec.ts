import { effectScope, ref } from 'vue';
import { useWatcherEditor } from '@/composables/useWatcherEditor';
import {
  getWatcherEditor,
  saveWatcherEdits,
  type WatcherEditOutcome,
  type WatcherEditSnapshot,
} from '@/services/config-editor';

vi.mock('@/services/config-editor', async (original) => ({
  ...(await original<typeof import('@/services/config-editor')>()),
  getWatcherEditor: vi.fn(),
  saveWatcherEdits: vi.fn(),
}));

function snapshot(): WatcherEditSnapshot {
  return {
    available: true,
    revision: 'first',
    watchers: [
      {
        id: 'docker.local',
        name: 'local',
        fields: {
          cron: {
            present: true,
            source: 'file',
            path: ['watcher', 'local', 'cron'],
            value: '0 6 * * *',
            effectiveValue: '0 6 * * *',
          },
          maintenancewindow: {
            present: true,
            source: 'file',
            path: ['watcher', 'local', 'maintenancewindow'],
            value: '0 1 * * *',
          },
          maintenancewindowtz: {
            present: false,
            source: 'default',
            path: ['watcher', 'local', 'maintenancewindowtz'],
            effectiveValue: 'UTC',
          },
          maintenancewindowscope: {
            present: false,
            source: 'default',
            path: ['watcher', 'local', 'maintenancewindowscope'],
            effectiveValue: 'install',
          },
        },
      },
    ],
  };
}

function outcome(overrides: Partial<WatcherEditOutcome> = {}): WatcherEditOutcome {
  return {
    status: 200,
    saved: true,
    applied: true,
    changedKeys: [],
    restartRequired: [],
    errors: [],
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

describe('useWatcherEditor mutants', () => {
  const scopes: ReturnType<typeof effectScope>[] = [];
  function setup() {
    const identity = ref({
      id: 'docker.local',
      name: 'local',
      agent: undefined as string | undefined,
    });
    const scope = effectScope();
    scopes.push(scope);
    return { identity, editor: scope.run(() => useWatcherEditor(() => identity.value))! };
  }
  beforeEach(() => {
    vi.mocked(getWatcherEditor).mockReset().mockResolvedValue(snapshot());
    vi.mocked(saveWatcherEdits).mockReset();
  });
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
  });

  it('starts idle with no error, conflict, reload flag or changes', () => {
    const { editor } = setup();
    expect(editor.active.value).toBe(false);
    expect(editor.loading.value).toBe(false);
    expect(editor.saving.value).toBe(false);
    expect(editor.errorKey.value).toBe('');
    expect(editor.conflict.value).toBe(false);
    expect(editor.needsReload.value).toBe(false);
    expect(editor.result.value).toBeUndefined();
    expect(editor.changes.value).toEqual([]);
    expect(editor.canSave.value).toBe(false);
    expect(editor.hasProblems.value).toBe(false);
  });

  it.each([
    ['file unavailable', () => ({ ...snapshot(), available: false })],
    ['no revision', () => ({ ...snapshot(), revision: undefined })],
  ])('stays read-only when the load stops early (%s)', async (_name, build) => {
    const { editor } = setup();
    vi.mocked(getWatcherEditor).mockResolvedValue(build());
    await editor.open();
    expect(editor.row.value?.id).toBe('docker.local');
    expect(editor.editable('cron')).toBe(false);
    editor.setValue('cron', 'new');
    editor.remove('cron');
    expect(editor.drafts.value).toEqual({});
    expect(editor.changes.value).toEqual([]);
    expect(editor.canSave.value).toBe(false);
    await editor.save();
    expect(saveWatcherEdits).not.toHaveBeenCalled();
  });

  it('keeps the reference draft empty even when the reference carries a value', async () => {
    const { editor } = setup();
    const data = snapshot();
    data.watchers[0].fields.cron = {
      present: true,
      source: 'reference',
      path: ['watcher', 'local', 'cron'],
      value: 'secret-value',
      effectiveValue: 'secret-effective',
      readOnlyReason: 'referenced-field',
    };
    vi.mocked(getWatcherEditor).mockResolvedValue(data);
    await editor.open();
    expect(editor.drafts.value.cron).toEqual({ operation: 'keep', value: '' });
    expect(editor.drafts.value.maintenancewindow).toEqual({
      operation: 'keep',
      value: '0 1 * * *',
    });
    expect(editor.drafts.value.maintenancewindowtz).toEqual({ operation: 'keep', value: 'UTC' });
  });

  it('records a remove draft with an empty value', async () => {
    const { editor } = setup();
    await editor.open();
    editor.remove('cron');
    expect(editor.drafts.value.cron).toEqual({ operation: 'remove', value: '' });
    // Absent fields cannot be removed.
    editor.remove('maintenancewindowtz');
    expect(editor.drafts.value.maintenancewindowtz).toEqual({ operation: 'keep', value: 'UTC' });
  });

  it('reports no changes for fields without a path or drafts and tolerates a missing row', async () => {
    const { editor } = setup();
    expect(editor.changes.value).toEqual([]);

    const data = snapshot();
    data.watchers[0].fields.cron = { present: true, source: 'reference' } as never;
    vi.mocked(getWatcherEditor).mockResolvedValue(data);
    await editor.open();
    editor.drafts.value.cron = { operation: 'set', value: 'sneaky' };
    editor.drafts.value.maintenancewindow = { operation: 'remove', value: '' };
    expect(editor.changes.value).toEqual([
      { path: ['watcher', 'local', 'maintenancewindow'], operation: 'remove' },
    ]);

    editor.drafts.value = {};
    expect(editor.changes.value).toEqual([]);
  });

  describe('canSave', () => {
    async function dirty() {
      const ctx = setup();
      await ctx.editor.open();
      ctx.editor.setValue('cron', 'draft');
      expect(ctx.editor.canSave.value).toBe(true);
      return ctx;
    }

    it('is false when not active', async () => {
      const { editor } = await dirty();
      editor.active.value = false;
      expect(editor.canSave.value).toBe(false);
    });

    it('is false without a revision even with a draft', async () => {
      const { editor } = setup();
      vi.mocked(getWatcherEditor).mockResolvedValue({ ...snapshot(), revision: undefined });
      await editor.open();
      editor.drafts.value.cron = { operation: 'set', value: 'draft' };
      expect(editor.active.value).toBe(true);
      expect(editor.loading.value).toBe(false);
      expect(editor.changes.value).toHaveLength(1);
      expect(editor.canSave.value).toBe(false);
    });

    it('is false while a load is pending', async () => {
      const { editor } = await dirty();
      const pending = deferred<WatcherEditSnapshot>();
      vi.mocked(getWatcherEditor).mockReturnValueOnce(pending.promise);
      const opening = editor.open();
      expect(editor.loading.value).toBe(true);
      expect(editor.canSave.value).toBe(false);
      pending.resolve(snapshot());
      await opening;
    });

    it('is false while saving', async () => {
      const { editor } = await dirty();
      const pending = deferred<WatcherEditOutcome>();
      vi.mocked(saveWatcherEdits).mockReturnValueOnce(pending.promise);
      const saving = editor.save();
      expect(editor.saving.value).toBe(true);
      expect(editor.canSave.value).toBe(false);
      pending.resolve(outcome());
      await saving;
    });

    it('is false when the draft returns to the stored value', async () => {
      const { editor } = await dirty();
      editor.setValue('cron', '0 6 * * *');
      expect(editor.changes.value).toEqual([]);
      expect(editor.canSave.value).toBe(false);
      await editor.save();
      expect(saveWatcherEdits).not.toHaveBeenCalled();
    });

    it('is false on a freshly opened editor with nothing edited', async () => {
      const { editor } = setup();
      await editor.open();
      expect(editor.canSave.value).toBe(false);
      await editor.save();
      expect(saveWatcherEdits).not.toHaveBeenCalled();
      expect(editor.saving.value).toBe(false);
    });
  });

  describe('stale load completions', () => {
    it('does not let a cancelled load overwrite the newer snapshot', async () => {
      const { editor } = setup();
      const stale = deferred<WatcherEditSnapshot>();
      vi.mocked(getWatcherEditor).mockReturnValueOnce(stale.promise);
      const old = editor.open();
      editor.cancel();
      await editor.open();
      expect(editor.loading.value).toBe(false);

      stale.resolve({ ...snapshot(), revision: 'obsolete' });
      await old;

      editor.setValue('cron', 'draft');
      vi.mocked(saveWatcherEdits).mockResolvedValue(outcome());
      await editor.save();
      expect(saveWatcherEdits).toHaveBeenCalledWith({
        revision: 'first',
        changes: [{ path: ['watcher', 'local', 'cron'], operation: 'set', value: 'draft' }],
      });
    });

    it('keeps loading set when a cancelled load settles while a newer one is pending', async () => {
      const { editor } = setup();
      const stale = deferred<WatcherEditSnapshot>();
      const fresh = deferred<WatcherEditSnapshot>();
      vi.mocked(getWatcherEditor)
        .mockReturnValueOnce(stale.promise)
        .mockReturnValueOnce(fresh.promise);
      const old = editor.open();
      editor.cancel();
      const current = editor.open();
      expect(editor.loading.value).toBe(true);

      stale.resolve(snapshot());
      await old;
      expect(editor.loading.value).toBe(true);

      fresh.resolve(snapshot());
      await current;
      expect(editor.loading.value).toBe(false);
    });

    it('keeps saving set when a cancelled save settles while a newer one is pending', async () => {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'first-draft');
      const staleSave = deferred<WatcherEditOutcome>();
      const freshSave = deferred<WatcherEditOutcome>();
      vi.mocked(saveWatcherEdits)
        .mockReturnValueOnce(staleSave.promise)
        .mockReturnValueOnce(freshSave.promise);
      const first = editor.save();
      editor.cancel();
      await editor.open();
      editor.setValue('cron', 'second-draft');
      const second = editor.save();
      expect(editor.saving.value).toBe(true);

      staleSave.resolve(outcome());
      await first;
      expect(editor.saving.value).toBe(true);
      expect(editor.result.value).toBeUndefined();

      freshSave.resolve(outcome({ revision: 'next' }));
      await second;
      expect(editor.saving.value).toBe(false);
      expect(editor.result.value?.revision).toBe('next');
    });
  });

  describe('save outcomes', () => {
    it('clears a previous error and result when a save starts and succeeds', async () => {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'draft');
      editor.errorKey.value = 'saveUncertain';
      vi.mocked(saveWatcherEdits).mockResolvedValue(outcome());
      await editor.save();
      expect(editor.errorKey.value).toBe('');
      expect(editor.conflict.value).toBe(false);
      expect(editor.needsReload.value).toBe(true);
      expect(editor.result.value?.saved).toBe(true);
    });

    it('allows a retry after a refused save that was neither saved nor a conflict', async () => {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'draft');
      vi.mocked(saveWatcherEdits).mockResolvedValue(
        outcome({ status: 400, saved: false, applied: false }),
      );
      await editor.save();
      expect(editor.conflict.value).toBe(false);
      expect(editor.needsReload.value).toBe(false);
      expect(editor.canSave.value).toBe(true);
      expect(editor.hasProblems.value).toBe(true);
    });

    it('marks a conflict and requires a reload even though nothing was saved', async () => {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'draft');
      vi.mocked(saveWatcherEdits).mockResolvedValue(
        outcome({ status: 409, saved: false, applied: false }),
      );
      await editor.save();
      expect(editor.conflict.value).toBe(true);
      expect(editor.needsReload.value).toBe(true);
    });

    it('marks a saved write as needing a reload without a conflict', async () => {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'draft');
      vi.mocked(saveWatcherEdits).mockResolvedValue(outcome({ status: 200 }));
      await editor.save();
      expect(editor.conflict.value).toBe(false);
      expect(editor.needsReload.value).toBe(true);
    });
  });

  describe('hasProblems', () => {
    async function withOutcome(next: WatcherEditOutcome) {
      const { editor } = setup();
      await editor.open();
      editor.setValue('cron', 'draft');
      vi.mocked(saveWatcherEdits).mockResolvedValue(next);
      await editor.save();
      return editor;
    }

    it('is false for a clean outcome with no reload', async () => {
      const editor = await withOutcome(outcome());
      expect(editor.hasProblems.value).toBe(false);
    });

    it('is false for a clean reload that has no reconcile report', async () => {
      const editor = await withOutcome(outcome({ reload: { applied: true, errors: [] } }));
      expect(editor.hasProblems.value).toBe(false);
    });

    it('is false for a clean reload with a zero-error reconcile report', async () => {
      const editor = await withOutcome(
        outcome({
          reload: {
            applied: true,
            errors: [],
            reconcile: { added: 1, changed: 0, removed: 0, unchanged: 2, errors: 0 },
          },
        }),
      );
      expect(editor.hasProblems.value).toBe(false);
    });
  });
});
