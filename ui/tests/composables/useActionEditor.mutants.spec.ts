import { effectScope, ref } from 'vue';
import { useActionEditor } from '@/composables/useActionEditor';
import { type ActionIdentity, getActionEditor, saveActionEdits } from '@/services/action-editor';
import { actionOutcome, actionSnapshot } from '../helpers/action-editor';

vi.mock('@/services/action-editor', async (original) => ({
  ...(await original<typeof import('@/services/action-editor')>()),
  getActionEditor: vi.fn(),
  saveActionEdits: vi.fn(),
}));

describe('action editor mutants', () => {
  const scopes: ReturnType<typeof effectScope>[] = [];
  beforeEach(() => {
    vi.mocked(getActionEditor).mockReset().mockResolvedValue(actionSnapshot());
    vi.mocked(saveActionEdits).mockReset().mockResolvedValue(actionOutcome());
  });
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
  });
  function setup() {
    const identity = ref<ActionIdentity>({ id: 'docker.policy', type: 'docker', name: 'policy' });
    const scope = effectScope();
    scopes.push(scope);
    const editor = scope.run(() => useActionEditor(() => identity.value));
    if (!editor) throw new Error('Missing active scope');
    return { editor, identity };
  }
  function expectReset(editor: ReturnType<typeof setup>['editor']) {
    expect(editor.active.value).toBe(false);
    expect(editor.loading.value).toBe(false);
    expect(editor.saving.value).toBe(false);
    expect(editor.row.value).toBeUndefined();
    expect(editor.drafts.value).toEqual({});
    expect(editor.errorKey.value).toBe('');
    expect(editor.result.value).toBeUndefined();
    expect(editor.conflict.value).toBe(false);
    expect(editor.needsReload.value).toBe(false);
    expect(editor.canSave.value).toBe(false);
  }

  it('starts empty and inactive', () => {
    const { editor } = setup();
    expectReset(editor);
  });

  it('cancel clears every piece of state after a conflicted save', async () => {
    vi.mocked(saveActionEdits).mockResolvedValueOnce(
      actionOutcome({ status: 409, saved: false, applied: false }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '8');
    await editor.save();
    expect(editor.conflict.value).toBe(true);
    expect(editor.needsReload.value).toBe(true);
    expect(editor.result.value).toBeDefined();
    editor.cancel();
    expectReset(editor);
  });

  it('cancel clears a load error and an in-flight load', async () => {
    vi.mocked(getActionEditor).mockRejectedValueOnce(new Error('down'));
    const { editor } = setup();
    await editor.open();
    expect(editor.errorKey.value).toBe('loadFailed');
    editor.cancel();
    expectReset(editor);

    const pending = Promise.withResolvers<ReturnType<typeof actionSnapshot>>();
    vi.mocked(getActionEditor).mockReturnValueOnce(pending.promise);
    const opening = editor.open();
    expect(editor.loading.value).toBe(true);
    expect(editor.active.value).toBe(true);
    editor.cancel();
    expectReset(editor);
    pending.resolve(actionSnapshot());
    await opening;
    expectReset(editor);
  });

  it('cancel clears an in-flight save and drops its outcome', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof actionOutcome>>();
    vi.mocked(saveActionEdits).mockReturnValueOnce(pending.promise);
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '8');
    const saving = editor.save();
    expect(editor.saving.value).toBe(true);
    editor.cancel();
    expectReset(editor);
    pending.resolve(actionOutcome());
    await saving;
    expectReset(editor);
  });

  it('clears a stale error and result when a new save starts', async () => {
    vi.mocked(saveActionEdits).mockRejectedValueOnce(new Error('network'));
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '8');
    await editor.save();
    expect(editor.errorKey.value).toBe('saveUncertain');
    // Force a second attempt past the reload lock to see the per-save reset.
    editor.needsReload.value = false;
    const pending = Promise.withResolvers<ReturnType<typeof actionOutcome>>();
    vi.mocked(saveActionEdits).mockReturnValueOnce(pending.promise);
    const saving = editor.save();
    expect(editor.errorKey.value).toBe('');
    expect(editor.result.value).toBeUndefined();
    expect(editor.saving.value).toBe(true);
    pending.resolve(actionOutcome());
    await saving;
    expect(editor.saving.value).toBe(false);
    expect(editor.conflict.value).toBe(false);
    expect(editor.result.value?.saved).toBe(true);
  });

  it('shows a blank draft for a field with no stored or effective value', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.order = {
      present: false,
      source: 'default',
      path: ['Action', 'Docker', 'Policy', 'order'],
    };
    snapshot.actions[0].fields.auto = {
      present: false,
      source: 'default',
      path: ['Action', 'Docker', 'Policy', 'auto'],
    };
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.order).toEqual({ operation: 'keep', value: '' });
    expect(editor.drafts.value.auto).toEqual({ operation: 'keep', value: '' });
    expect(editor.drafts.value.concurrency).toEqual({ operation: 'keep', value: '3' });
  });

  it('keeps non-auto values verbatim and lowercases only auto strings', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.auto.value = 'OnInclude';
    snapshot.actions[0].fields.order.value = 7;
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.auto?.value).toBe('oninclude');
    expect(editor.drafts.value.order?.value).toBe('7');
  });

  it('reads a reference field or an agent row as blank independently', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.order = {
      present: true,
      source: 'reference',
      path: ['Action', 'Docker', 'Policy', 'order'],
      value: 5,
    };
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.order?.value).toBe('');
    expect(editor.drafts.value.concurrency?.value).toBe('3');
  });

  it('ignores a draft whose field has no path and an unseeded draft with a path', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.order = { present: false, source: 'default' };
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    editor.drafts.value.order = { operation: 'set', value: '9' };
    expect(editor.changes.value).toEqual([]);
    editor.drafts.value = {};
    expect(editor.changes.value).toEqual([]);
    expect(editor.canSave.value).toBe(false);
  });

  it('refuses to save unless every precondition holds', async () => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '9');
    expect(editor.canSave.value).toBe(true);
    editor.active.value = false;
    expect(editor.canSave.value).toBe(false);
    editor.active.value = true;
    editor.loading.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.loading.value = false;
    editor.saving.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.saving.value = false;
    editor.needsReload.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.needsReload.value = false;
    expect(editor.canSave.value).toBe(true);
  });

  it('refuses to save without a revision even with drafted changes', async () => {
    const snapshot = actionSnapshot();
    snapshot.available = false;
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.active.value).toBe(true);
    expect(editor.loading.value).toBe(false);
    editor.drafts.value.order = { operation: 'set', value: '9' };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.canSave.value).toBe(false);
    await editor.save();
    expect(saveActionEdits).not.toHaveBeenCalled();
  });

  it('only counts a reported reconcile error, not a missing reconcile block', async () => {
    vi.mocked(saveActionEdits).mockResolvedValueOnce(
      actionOutcome({ reload: { applied: true, errors: [] } }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '9');
    await editor.save();
    expect(editor.result.value?.reload).toBeDefined();
    expect(editor.hasProblems.value).toBe(false);
  });

  it('resets on an identity change before the next tick', async () => {
    const { editor, identity } = setup();
    await editor.open();
    editor.setValue('order', '9');
    identity.value = { ...identity.value, name: 'other' };
    expectReset(editor);
  });

  it('has no revision before the first load', () => {
    const { editor } = setup();
    editor.active.value = true;
    editor.row.value = actionSnapshot().actions[0] as never;
    editor.drafts.value.order = { operation: 'set', value: '9' };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.canSave.value).toBe(false);
  });

  it('drops the revision when a load fails after it was read', async () => {
    const snapshot = actionSnapshot();
    delete (snapshot.actions[0].fields as Partial<(typeof snapshot.actions)[0]['fields']>).order;
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.errorKey.value).toBe('loadFailed');
    editor.row.value = actionSnapshot().actions[0] as never;
    editor.drafts.value.order = { operation: 'set', value: '9' };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.active.value).toBe(true);
    expect(editor.canSave.value).toBe(false);
  });

  it('lets a stale load finish without clearing the newer load', async () => {
    const first = Promise.withResolvers<ReturnType<typeof actionSnapshot>>();
    const second = Promise.withResolvers<ReturnType<typeof actionSnapshot>>();
    vi.mocked(getActionEditor)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { editor, identity } = setup();
    const stale = editor.open();
    identity.value = { ...identity.value, name: 'other' };
    identity.value = { ...identity.value, name: 'policy' };
    const fresh = editor.open();
    expect(editor.loading.value).toBe(true);
    first.resolve(actionSnapshot());
    await stale;
    expect(editor.loading.value).toBe(true);
    second.resolve(actionSnapshot());
    await fresh;
    expect(editor.loading.value).toBe(false);
  });

  it('lets a stale save finish without unlocking the newer save', async () => {
    const first = Promise.withResolvers<ReturnType<typeof actionOutcome>>();
    const second = Promise.withResolvers<ReturnType<typeof actionOutcome>>();
    vi.mocked(saveActionEdits)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '9');
    const stale = editor.save();
    editor.cancel();
    await editor.open();
    editor.setValue('order', '9');
    const fresh = editor.save();
    expect(editor.saving.value).toBe(true);
    first.resolve(actionOutcome());
    await stale;
    expect(editor.saving.value).toBe(true);
    second.resolve(actionOutcome());
    await fresh;
    expect(editor.saving.value).toBe(false);
  });

  it('does not demand a reload for a rejected save that changed nothing', async () => {
    vi.mocked(saveActionEdits).mockResolvedValueOnce(
      actionOutcome({ status: 422, saved: false, applied: false }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '9');
    await editor.save();
    expect(editor.conflict.value).toBe(false);
    expect(editor.needsReload.value).toBe(false);
    expect(editor.hasProblems.value).toBe(true);
    expect(editor.canSave.value).toBe(true);
  });

  it('removes a present field and saves the removal', async () => {
    const { editor } = setup();
    await editor.open();
    editor.remove('order');
    expect(editor.drafts.value.order).toEqual({ operation: 'remove', value: '' });
    expect(editor.changes.value).toEqual([
      { path: ['Action', 'docker', 'Policy', 'order'], operation: 'remove' },
    ]);
    expect(editor.canSave.value).toBe(true);
    await editor.save();
    expect(saveActionEdits).toHaveBeenCalledWith({
      revision: 'initial',
      changes: [{ path: ['Action', 'docker', 'Policy', 'order'], operation: 'remove' }],
    });
  });

  it('leaves an unparseable draft out of the saved changes', async () => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', '');
    editor.setValue('auto', 'none');
    expect(editor.changes.value).toEqual([
      { path: ['Action', 'docker', 'Policy', 'auto'], operation: 'set', value: 'none' },
    ]);
    const absent = actionSnapshot();
    absent.actions[0].fields.order = {
      present: false,
      source: 'default',
      path: ['Action', 'docker', 'Policy', 'order'],
    };
    vi.mocked(getActionEditor).mockResolvedValue(absent);
    await editor.open();
    editor.setValue('order', 'abc');
    expect(editor.changes.value).toEqual([]);
  });

  it.each([
    ['0', false],
    ['-1', false],
    ['1.5', false],
    ['1', true],
    ['4', true],
  ])('accepts concurrency %j only as a positive integer (%s)', async (value, valid) => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('concurrency', value);
    expect(editor.invalid('concurrency')).toBe(!valid);
  });

  it.each(['0', '-1', '1.5'])('accepts order %j as any finite number', async (value) => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('order', value);
    expect(editor.invalid('order')).toBe(false);
  });

  it('only lowercases and renames the auto field when seeding drafts', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.order.value = true;
    snapshot.actions[0].fields.concurrency.value = 'MiXed';
    vi.mocked(getActionEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.order?.value).toBe('true');
    expect(editor.drafts.value.concurrency?.value).toBe('MiXed');
    expect(editor.drafts.value.auto?.value).toBe('all');
  });

  it('treats a field missing from the row as not editable', async () => {
    const { editor } = setup();
    await editor.open();
    const row = editor.row.value as { fields: Record<string, unknown> };
    delete row.fields.order;
    expect(editor.editable('order')).toBe(false);
    editor.remove('order');
    expect(editor.drafts.value.order?.operation).toBe('keep');
  });

  it('is clean when there is no result at all', () => {
    const { editor } = setup();
    expect(editor.hasProblems.value).toBe(false);
  });
});
